import { EntityManager, type DataSource } from 'typeorm';


import { redriveFailedOutbox } from './outbox-redrive';
import { OutboxService } from './outbox.service';
import type { DomainEvent } from './outbox.types';
import { OutboxTransactionRequiredError } from '../errors/platform-errors';
import { ProcessedEventTypeOrmStore } from '../idempotency/processed-event.typeorm-store';

const EVENT: DomainEvent = {
  aggregateType: 'catalog.product',
  aggregateId: '019268ab-0000-7000-8000-000000000001',
  topic: 'product.changed',
  eventType: 'product.changed',
  eventVersion: 1,
  payload: { a: 1 },
  correlationId: '019268ab-0000-7000-8000-0000000000aa',
};

/** An EntityManager double whose transaction state is controllable. */
function manager(active: boolean): { tx: EntityManager; query: jest.Mock } {
  const query = jest.fn().mockResolvedValue(undefined);
  const tx = Object.create(EntityManager.prototype) as EntityManager;
  Object.assign(tx, { query, queryRunner: { isTransactionActive: active } });
  return { tx, query };
}

describe('OutboxService (unit)', () => {
  it('should insert all fourteen columns, serialising the payload, inside the caller transaction', async () => {
    const { tx, query } = manager(true);

    const row = await new OutboxService().append(EVENT, tx);

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO platform.outbox_event');
    expect(params).toHaveLength(14);
    expect(params[7]).toBe(JSON.stringify({ a: 1 }));
    expect(row.key).toBe(EVENT.aggregateId);
  });

  it('should refuse a handle that is not an EntityManager, and an EntityManager with no open transaction', async () => {
    const outbox = new OutboxService();

    await expect(outbox.append(EVENT, {})).rejects.toBeInstanceOf(OutboxTransactionRequiredError);
    await expect(outbox.append(EVENT, manager(false).tx)).rejects.toBeInstanceOf(OutboxTransactionRequiredError);
  });

  it('should keep the operator detail out of the client message', async () => {
    const error = await new OutboxService().append(EVENT, manager(false).tx).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OutboxTransactionRequiredError);
    expect((error as OutboxTransactionRequiredError).message).toBe('The request could not be completed.');
    expect((error as OutboxTransactionRequiredError).context).toMatchObject({ reason: expect.any(String) });
  });
});

describe('redriveFailedOutbox (unit)', () => {
  const dataSource = (rows: Array<{ topic: string; n: number }>): { ds: DataSource; query: jest.Mock } => {
    const query = jest.fn().mockResolvedValue(rows);
    return { ds: { query } as unknown as DataSource, query };
  };

  it('should run the UPDATE with null filters by default and sum the per-topic counts', async () => {
    const { ds, query } = dataSource([
      { topic: 'a.b', n: 2 },
      { topic: 'c.d', n: 1 },
    ]);

    const result = await redriveFailedOutbox(ds);

    expect(result).toEqual({ dryRun: false, total: 3, byTopic: { 'a.b': 2, 'c.d': 1 } });
    expect(query.mock.calls[0]?.[0]).toContain('UPDATE platform.outbox_event');
    expect(query.mock.calls[0]?.[1]).toEqual([null, null]);
  });

  it('should run a read-only count on a dry run, passing the filters as parameters', async () => {
    const { ds, query } = dataSource([{ topic: 'a.b', n: 5 }]);

    const result = await redriveFailedOutbox(ds, { dryRun: true, topic: 'a.b', id: '019268ab-0000-7000-8000-000000000001' });

    expect(result.dryRun).toBe(true);
    expect(query.mock.calls[0]?.[0]).not.toContain('UPDATE');
    expect(query.mock.calls[0]?.[1]).toEqual(['a.b', '019268ab-0000-7000-8000-000000000001']);
  });

  it('should never interpolate a filter into the SQL text', async () => {
    const { ds, query } = dataSource([]);

    await redriveFailedOutbox(ds, { topic: "x' OR '1'='1" });

    expect(query.mock.calls[0]?.[0]).not.toContain("x' OR");
    expect(query.mock.calls[0]?.[1]).toEqual(["x' OR '1'='1", null]);
  });
});

describe('ProcessedEventTypeOrmStore (unit)', () => {
  it('should look a key up with parameters and upsert with ON CONFLICT DO NOTHING', async () => {
    const query = jest.fn().mockResolvedValueOnce([{ '?column?': 1 }]).mockResolvedValueOnce(undefined);
    const store = new ProcessedEventTypeOrmStore({ query } as unknown as DataSource);
    const key = { consumerGroup: 'g', eventId: '019268ab-0000-7000-8000-000000000123' };

    await expect(store.has(key)).resolves.toBe(true);
    await store.markProcessed(key);

    expect(query.mock.calls[0]?.[1]).toEqual(['g', key.eventId]);
    expect(query.mock.calls[1]?.[0]).toContain('ON CONFLICT (consumer_group, event_id) DO NOTHING');
    expect(query.mock.calls[1]?.[1]).toEqual(['g', key.eventId, 'OK']);
  });

  it('should report an unseen key as not processed', async () => {
    const store = new ProcessedEventTypeOrmStore({ query: jest.fn().mockResolvedValue([]) } as unknown as DataSource);

    await expect(store.has({ consumerGroup: 'g', eventId: '019268ab-0000-7000-8000-000000000123' })).resolves.toBe(false);
  });
});
