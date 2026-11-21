import { runWithCorrelation } from '@lib/shared';

import { buildOutboxRecord } from './outbox-record.factory';
import type { DomainEvent } from './outbox.types';

const event: DomainEvent<{ productId: string }> = {
  aggregateType: 'catalog.product',
  aggregateId: '019268ab-0000-7000-8000-000000000001',
  topic: 'product.changed',
  eventType: 'product.changed',
  eventVersion: 1,
  payload: { productId: 'p-1' },
};

describe('buildOutboxRecord', () => {
  it('should populate every NOT NULL column and use the aggregate id as the partition key', () => {
    const now = new Date('2026-09-02T14:30:00.000Z');

    const row = buildOutboxRecord(event, now);

    expect(row).toMatchObject({
      aggregate_type: 'catalog.product',
      aggregate_id: event.aggregateId,
      key: event.aggregateId,
      topic: 'product.changed',
      event_type: 'product.changed',
      event_version: 1,
      payload: { productId: 'p-1' },
      occurred_at: '2026-09-02T14:30:00.000Z',
      publication_status: 'PENDING',
    });
    expect(row.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(row.correlation_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  });

  it('should take the correlation id from the current request context', () => {
    const row = runWithCorrelation('req-corr-1', () => buildOutboxRecord(event));

    expect(row.correlation_id).toBe('req-corr-1');
  });

  it('should prefer an explicit correlation id and occurredAt', () => {
    const row = buildOutboxRecord({ ...event, correlationId: 'explicit', occurredAt: new Date('2026-01-01T00:00:00.000Z') });

    expect(row.correlation_id).toBe('explicit');
    expect(row.occurred_at).toBe('2026-01-01T00:00:00.000Z');
  });

  it('should reject a missing aggregate id or a bad version', () => {
    expect(() => buildOutboxRecord({ ...event, aggregateId: '' })).toThrow('aggregateId');
    expect(() => buildOutboxRecord({ ...event, eventVersion: 0 })).toThrow('eventVersion');
  });
});
