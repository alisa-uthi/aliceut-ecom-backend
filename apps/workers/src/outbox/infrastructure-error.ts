/**
 * Splits relay failures into three classes with different remedies:
 *
 * - INFRASTRUCTURE (Kafka or the Schema Registry unreachable, a reset connection, a request
 *   timeout, a registry 5xx): nothing is wrong with the row, so it
 *   must not spend an attempt. The pass stops and the whole relay backs off.
 * - SCHEMA MISSING (the registry answers 404 for a topic's subject, `isSchemaMissingError`): permanent
 *   until the schema is registered, and a condition of one TOPIC. The relay skips that topic's rows and
 *   keeps publishing the others; it is neither an outage nor one row's fault.
 * - ROW (a payload that does not fit its schema, a message the broker refuses as invalid): the row
 *   itself is bad, so each try counts toward OUTBOX_MAX_ATTEMPTS and the row ends FAILED.
 *
 * Detection is by error name and code rather than `instanceof`: kafkajs and the registry client
 * each ship their own error classes, a cause chain may wrap them, and a name check keeps this
 * module free of those packages.
 */
const INFRA_ERROR_NAMES: ReadonlySet<string> = new Set([
  'KafkaJSConnectionError',
  'KafkaJSConnectionClosedError',
  'KafkaJSRequestTimeoutError',
  'KafkaJSNumberOfRetriesExceeded',
  'KafkaJSBrokerNotFound',
  'KafkaJSNonRetriableError', // kafkajs wraps the underlying (often network) cause in this one: see `cause`
  'EventInfrastructureError',
]);

/** Names that are only infrastructure when they are not the wrapper kafkajs puts around a row error. */
const WRAPPER_NAMES: ReadonlySet<string> = new Set(['KafkaJSNonRetriableError', 'KafkaJSNumberOfRetriesExceeded']);

const NETWORK_CODES = /^(ECONN[A-Z]+|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_[A-Z_]+)$/;
const MAX_DEPTH = 6;
const SERVER_ERROR_FLOOR = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** True when the error, or anything in its cause chain, is an infrastructure failure. */
export function isInfrastructureError(error: unknown, depth = 0): boolean {
  if (!isRecord(error) || depth > MAX_DEPTH) {
    return false;
  }
  const name = error['name'];
  const code = error['code'];
  const status = error['status'];
  if (typeof name === 'string' && INFRA_ERROR_NAMES.has(name) && !WRAPPER_NAMES.has(name)) {
    return true;
  }
  if (typeof code === 'string' && NETWORK_CODES.test(code)) {
    return true;
  }
  if (typeof status === 'number' && status >= SERVER_ERROR_FLOOR) {
    return true; // Schema Registry (or its proxy) answering 5xx
  }
  // A registry 404 is deliberately NOT infrastructure: it means a subject is not registered, which is
  // permanent and a condition of one topic (EventSchemaMissingError), not an outage of the relay.
  // kafkajs flags errors the broker says are transient (leader election, coordinator loading).
  if (error['retriable'] === true) {
    return true;
  }
  // undici/fetch: `TypeError: fetch failed` carries the network error as its cause.
  if (name === 'TypeError' && typeof error['message'] === 'string' && error['message'] === 'fetch failed') {
    return true;
  }
  // The wrappers decide by what they wrap, and a retries-exhausted wrapper of a transient error is infrastructure.
  const nested: unknown[] = [error['cause'], error['originalError'], ...(Array.isArray(error['errors']) ? (error['errors'] as unknown[]) : [])];
  if (typeof name === 'string' && name === 'KafkaJSNumberOfRetriesExceeded' && nested.every((n) => n === undefined)) {
    return true;
  }
  return nested.some((candidate) => isInfrastructureError(candidate, depth + 1));
}

/**
 * True for the registry's "subject not found" (HTTP 404 from the registry client, or our own
 * EventSchemaMissingError). The serializer and this classifier must agree: a 404 is never
 * infrastructure, so an unregistered topic cannot stop the pass and starve every other topic.
 */
export function isSchemaMissingError(error: unknown, depth = 0): boolean {
  if (!isRecord(error) || depth > MAX_DEPTH) {
    return false;
  }
  if (error['name'] === 'EventSchemaMissingError') {
    return true;
  }
  if (error['status'] === 404 && error['name'] === 'ResponseError') {
    return true;
  }
  return [error['cause'], error['originalError']].some((candidate) => isSchemaMissingError(candidate, depth + 1));
}
