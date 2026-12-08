import { isInfrastructureError, isSchemaMissingError } from './infrastructure-error';
import { EventInfrastructureError, EventSchemaMissingError } from '../errors/platform-errors';


function named(name: string, extra: Record<string, unknown> = {}, message = 'x'): Error {
  const error = new Error(message);
  error.name = name;
  return Object.assign(error, extra);
}

describe('isInfrastructureError', () => {
  it.each(['KafkaJSConnectionError', 'KafkaJSConnectionClosedError', 'KafkaJSRequestTimeoutError', 'KafkaJSBrokerNotFound'])(
    'should treat %s as infrastructure',
    (name) => {
      expect(isInfrastructureError(named(name))).toBe(true);
    },
  );

  it('should treat kafkajs retries-exhausted as infrastructure, directly or through its cause', () => {
    expect(isInfrastructureError(named('KafkaJSNumberOfRetriesExceeded'))).toBe(true);
    expect(isInfrastructureError(named('KafkaJSNumberOfRetriesExceeded', { cause: named('KafkaJSConnectionError') }))).toBe(true);
  });

  it('should not treat a retries-exhausted wrapper around a row error as infrastructure', () => {
    const rowError = named('KafkaJSProtocolError', { type: 'MESSAGE_TOO_LARGE', retriable: false });

    expect(isInfrastructureError(named('KafkaJSNumberOfRetriesExceeded', { cause: rowError }))).toBe(false);
  });

  it.each(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT'])(
    'should treat the network code %s as infrastructure, also inside a cause chain',
    (code) => {
      expect(isInfrastructureError(Object.assign(new Error('boom'), { code }))).toBe(true);
      expect(isInfrastructureError(new Error('outer', { cause: Object.assign(new Error('inner'), { code }) }))).toBe(true);
    },
  );

  it('should treat a registry 5xx as infrastructure', () => {
    expect(isInfrastructureError(named('ResponseError', { status: 500 }))).toBe(true);
    expect(isInfrastructureError(named('ResponseError', { status: 503 }))).toBe(true);
  });

  it('should NOT treat a registry 404 as infrastructure: it is a missing schema, a per-topic condition', () => {
    const notFound = named('ResponseError', { status: 404 });

    expect(isInfrastructureError(notFound)).toBe(false);
    expect(isSchemaMissingError(notFound)).toBe(true);
  });

  it('should find a missing schema inside a cause chain, and never confuse it with an outage', () => {
    const wrapped = new Error('outer', { cause: named('ResponseError', { status: 404 }) });

    expect(isSchemaMissingError(wrapped)).toBe(true);
    expect(isInfrastructureError(wrapped)).toBe(false);
    expect(isSchemaMissingError(named('ResponseError', { status: 503 }))).toBe(false);
    expect(isSchemaMissingError(named('ResponseError', { status: 422 }))).toBe(false);
    expect(isSchemaMissingError(undefined)).toBe(false);
  });

  it('should agree with the serializer: EventSchemaMissingError is missing-schema and not infrastructure', () => {
    const error = new EventSchemaMissingError('t', 'no schema');

    expect(isSchemaMissingError(error)).toBe(true);
    expect(isInfrastructureError(error)).toBe(false);
  });

  it('should not treat a registry 4xx other than 404 as infrastructure', () => {
    expect(isInfrastructureError(named('ResponseError', { status: 422 }))).toBe(false);
    expect(isInfrastructureError(named('ResponseError', { status: 401 }))).toBe(false);
  });

  it('should treat a transient broker error (retriable) as infrastructure and a refusal as a row error', () => {
    expect(isInfrastructureError(named('KafkaJSProtocolError', { type: 'LEADER_NOT_AVAILABLE', retriable: true }))).toBe(true);
    expect(isInfrastructureError(named('KafkaJSProtocolError', { type: 'MESSAGE_TOO_LARGE', retriable: false }))).toBe(false);
  });

  it('should treat undici "fetch failed" as infrastructure', () => {
    expect(isInfrastructureError(new TypeError('fetch failed'))).toBe(true);
  });

  it('should treat the platform infrastructure error as infrastructure', () => {
    expect(isInfrastructureError(new EventInfrastructureError('no subject', { subject: 's' }))).toBe(true);
  });

  it.each([
    ['a schema validation error', named('ConfluentSchemaRegistryValidationError', {}, 'invalid value for payload')],
    ['a plain Error', new Error('bad payload')],
    ['a string', 'boom'],
    ['undefined', undefined],
    ['null', null],
  ])('should not treat %s as infrastructure', (_label, error) => {
    expect(isInfrastructureError(error)).toBe(false);
  });

  it('should stop on a cyclic cause chain', () => {
    const a: Error & { cause?: unknown } = new Error('a');
    const b: Error & { cause?: unknown } = new Error('b');
    a.cause = b;
    b.cause = a;

    expect(isInfrastructureError(a)).toBe(false);
  });
});
