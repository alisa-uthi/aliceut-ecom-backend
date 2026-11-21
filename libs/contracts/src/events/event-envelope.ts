/**
 * Kafka event envelope (kafka-events.md 1, US-P-13). Field names are snake_case because they
 * mirror the Avro record exactly. The topic-specific `payload` is typed per event by the
 * producing module; this type owns only the outer fields.
 */
export interface EventEnvelope<TPayload = unknown> {
  /** UUIDv7, globally unique. The dedupe key for every consumer. */
  event_id: string;
  /** Fully-qualified type, e.g. `seller.kyc.submitted`. */
  event_type: string;
  /** Schema version, starting at 1. */
  event_version: number;
  /** ISO 8601 UTC with milliseconds, e.g. `2026-09-02T14:30:00.000Z`. */
  occurred_at: string;
  /** UUIDv7 propagated from the originating request or job. */
  correlation_id: string;
  payload: TPayload;
}

export const ENVELOPE_FIELDS = [
  'event_id',
  'event_type',
  'event_version',
  'occurred_at',
  'correlation_id',
  'payload',
] as const;

const ISO_UTC_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Returns the list of problems with an untrusted envelope; empty means valid. */
export function validateEnvelope(value: unknown): string[] {
  if (typeof value !== 'object' || value === null) {
    return ['envelope must be an object'];
  }
  const e = value as Record<string, unknown>;
  const problems: string[] = [];
  for (const field of ENVELOPE_FIELDS) {
    if (!(field in e) || e[field] === undefined || e[field] === null) {
      problems.push(`missing ${field}`);
    }
  }
  if (problems.length > 0) {
    return problems;
  }
  for (const field of ['event_id', 'event_type', 'correlation_id'] as const) {
    if (typeof e[field] !== 'string' || (e[field]).length === 0) {
      problems.push(`${field} must be a non-empty string`);
    }
  }
  if (!Number.isInteger(e['event_version']) || (e['event_version'] as number) < 1) {
    problems.push('event_version must be an integer >= 1');
  }
  if (typeof e['occurred_at'] !== 'string' || !ISO_UTC_MILLIS.test(e['occurred_at'])) {
    problems.push('occurred_at must be ISO 8601 UTC with milliseconds');
  }
  return problems;
}

export function isEventEnvelope(value: unknown): value is EventEnvelope {
  return validateEnvelope(value).length === 0;
}
