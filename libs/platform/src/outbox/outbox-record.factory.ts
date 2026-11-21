import { getCorrelationId, isUuid, uuidv7 } from '@lib/shared';

import type { DomainEvent, OutboxRecord } from './outbox.types';

function requireText(value: string, name: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${name} is required.`);
  }
}

/**
 * Pure construction of an outbox row from a DomainEvent: no I/O. The future TypeORM-backed
 * OutboxService persists the result inside the caller's transaction. Every column the schema
 * marks NOT NULL is populated here, so a bad event fails in the caller's code, not at the relay.
 */
export function buildOutboxRecord(event: DomainEvent, now: Date = new Date()): OutboxRecord {
  if (!isUuid(event.aggregateId)) {
    throw new TypeError('aggregateId must be a UUID: it is a UUID column and becomes the partition key.');
  }
  requireText(event.aggregateType, 'aggregateType');
  requireText(event.topic, 'topic');
  requireText(event.eventType, 'eventType');
  if (!Number.isInteger(event.eventVersion) || event.eventVersion < 1) {
    throw new TypeError('eventVersion must be an integer >= 1.');
  }
  // A request or job always has a correlation id; a scheduled job outside any context mints one.
  const correlationId = event.correlationId ?? getCorrelationId() ?? uuidv7();
  if (!isUuid(correlationId)) {
    throw new TypeError('correlationId must be a UUID: platform.outbox_event.correlation_id is a UUID column.');
  }
  const timestamp = now.toISOString();
  return {
    id: uuidv7(),
    aggregate_type: event.aggregateType,
    aggregate_id: event.aggregateId,
    topic: event.topic,
    key: event.aggregateId,
    event_type: event.eventType,
    event_version: event.eventVersion,
    payload: event.payload,
    correlation_id: correlationId,
    occurred_at: (event.occurredAt ?? now).toISOString(),
    publication_status: 'PENDING',
    attempt_count: 0,
    created_at: timestamp,
    updated_at: timestamp,
  };
}
