import { runWithCorrelation } from '@lib/shared';

import { buildOutboxRecord } from './outbox-record.factory';
import type { DomainEvent } from './outbox.types';

const AGGREGATE_ID = '019268ab-0000-7000-8000-000000000001';
const CORRELATION_ID = '019268ab-0000-7000-8000-0000000000aa';

const event: DomainEvent<{ productId: string }> = {
  aggregateType: 'catalog.product',
  aggregateId: AGGREGATE_ID,
  topic: 'product.changed',
  eventType: 'product.changed',
  eventVersion: 1,
  payload: { productId: 'p-1' },
};

describe('buildOutboxRecord', () => {
  it('should populate every column the insert must name, with the schema defaults explicit', () => {
    const now = new Date('2026-09-02T14:30:00.000Z');

    const row = buildOutboxRecord(event, now);

    expect(row).toMatchObject({
      aggregate_type: 'catalog.product',
      aggregate_id: AGGREGATE_ID,
      key: AGGREGATE_ID,
      topic: 'product.changed',
      event_type: 'product.changed',
      event_version: 1,
      payload: { productId: 'p-1' },
      occurred_at: '2026-09-02T14:30:00.000Z',
      publication_status: 'PENDING',
      attempt_count: 0,
      created_at: '2026-09-02T14:30:00.000Z',
      updated_at: '2026-09-02T14:30:00.000Z',
    });
    expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(row.correlation_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  });

  it('should leave no NOT NULL column undefined', () => {
    const row = buildOutboxRecord(event);

    for (const column of [
      'aggregate_type', 'aggregate_id', 'topic', 'key', 'event_type', 'event_version',
      'payload', 'correlation_id', 'occurred_at', 'created_at', 'updated_at',
    ] as const) {
      expect(row[column]).toBeDefined();
    }
  });

  it('should take the correlation id from the current request context', () => {
    const row = runWithCorrelation(CORRELATION_ID, () => buildOutboxRecord(event));

    expect(row.correlation_id).toBe(CORRELATION_ID);
  });

  it('should prefer an explicit correlation id and occurredAt', () => {
    const row = buildOutboxRecord({ ...event, correlationId: CORRELATION_ID, occurredAt: new Date('2026-01-01T00:00:00.000Z') });

    expect(row.correlation_id).toBe(CORRELATION_ID);
    expect(row.occurred_at).toBe('2026-01-01T00:00:00.000Z');
  });

  it.each([
    ['a missing aggregate id', { aggregateId: '' }, 'aggregateId'],
    ['a non-UUID aggregate id', { aggregateId: 'order-42' }, 'aggregateId'],
    ['an empty topic', { topic: '' }, 'topic'],
    ['a blank topic', { topic: '   ' }, 'topic'],
    ['an empty event type', { eventType: '' }, 'eventType'],
    ['an empty aggregate type', { aggregateType: '' }, 'aggregateType'],
    ['a zero version', { eventVersion: 0 }, 'eventVersion'],
    ['a fractional version', { eventVersion: 1.5 }, 'eventVersion'],
    ['a non-UUID correlation id', { correlationId: 'req-1' }, 'correlationId'],
  ])('should reject %s', (_label, override, field) => {
    expect(() => buildOutboxRecord({ ...event, ...override })).toThrow(field);
  });
});
