import { getCorrelationId, uuidv7 } from '@lib/shared';

import type { DomainEvent, OutboxRecord } from './outbox.types';

/**
 * Pure construction of an outbox row from a DomainEvent: no I/O. The future TypeORM-backed
 * OutboxService persists the result inside the caller's transaction.
 */
export function buildOutboxRecord(event: DomainEvent, now: Date = new Date()): OutboxRecord {
  if (!event.aggregateId) {
    throw new TypeError('aggregateId is required: it becomes the partition key.');
  }
  if (!Number.isInteger(event.eventVersion) || event.eventVersion < 1) {
    throw new TypeError('eventVersion must be an integer >= 1.');
  }
  return {
    id: uuidv7(),
    aggregate_type: event.aggregateType,
    aggregate_id: event.aggregateId,
    topic: event.topic,
    key: event.aggregateId,
    event_type: event.eventType,
    event_version: event.eventVersion,
    payload: event.payload,
    // A request or job always has a correlation id; a scheduled job outside any context mints one.
    correlation_id: event.correlationId ?? getCorrelationId() ?? uuidv7(),
    occurred_at: (event.occurredAt ?? now).toISOString(),
    publication_status: 'PENDING',
  };
}
