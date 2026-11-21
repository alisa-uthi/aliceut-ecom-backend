import { DataSource } from 'typeorm';

import { OutboxService } from './outbox.service';
import type { DomainEvent } from './outbox.types';
import { startTestDatabase, type TestDatabase } from '../../../../tools/test-db';
import { OutboxTransactionRequiredError } from '../errors/platform-errors';


jest.setTimeout(180_000);

const AGGREGATE_ID = '019268ab-0000-7000-8000-000000000001';
const CORRELATION_ID = '019268ab-0000-7000-8000-0000000000aa';

const event = (overrides: Partial<DomainEvent> = {}): DomainEvent => ({
  aggregateType: 'catalog.product',
  aggregateId: AGGREGATE_ID,
  topic: 'product.changed',
  eventType: 'product.changed',
  eventVersion: 1,
  payload: { product_id: AGGREGATE_ID, title: 'Kettle' },
  correlationId: CORRELATION_ID,
  ...overrides,
});

describe('OutboxService (real Postgres, real migrations)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  const outbox = new OutboxService();

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    // A stand-in domain table: the point is that domain row and outbox row share one transaction.
    await dataSource.query('CREATE SCHEMA probe');
    await dataSource.query('CREATE TABLE probe.product (id UUID PRIMARY KEY, title TEXT NOT NULL)');
  });

  afterAll(async () => {
    await dataSource.destroy();
    await db.stop();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE probe.product, platform.outbox_event');
  });

  const count = async (table: string): Promise<number> =>
    Number((await dataSource.query<Array<{ n: string }>>(`SELECT count(*) AS n FROM ${table}`))[0]?.n);

  it('should commit the domain row and the outbox row together (US-P-10)', async () => {
    await dataSource.transaction(async (em) => {
      await em.query(`INSERT INTO probe.product (id, title) VALUES ($1, 'Kettle')`, [AGGREGATE_ID]);
      await outbox.append(event(), em);
    });

    expect(await count('probe.product')).toBe(1);
    const rows = await dataSource.query<Array<Record<string, unknown>>>('SELECT * FROM platform.outbox_event');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      aggregate_type: 'catalog.product',
      aggregate_id: AGGREGATE_ID,
      key: AGGREGATE_ID,
      topic: 'product.changed',
      event_type: 'product.changed',
      event_version: 1,
      correlation_id: CORRELATION_ID,
      publication_status: 'PENDING',
      attempt_count: 0,
      published_at: null,
      payload: { product_id: AGGREGATE_ID, title: 'Kettle' },
    });
    expect(rows[0]?.['created_at']).toBeInstanceOf(Date);
    expect(rows[0]?.['updated_at']).toBeInstanceOf(Date);
  });

  it('should leave no outbox row when the transaction rolls back after the append', async () => {
    await expect(
      dataSource.transaction(async (em) => {
        await em.query(`INSERT INTO probe.product (id, title) VALUES ($1, 'Kettle')`, [AGGREGATE_ID]);
        await outbox.append(event(), em);
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');

    expect(await count('probe.product')).toBe(0);
    expect(await count('platform.outbox_event')).toBe(0);
  });

  it('should leave no outbox row when the domain write fails after the append', async () => {
    await expect(
      dataSource.transaction(async (em) => {
        await outbox.append(event(), em);
        await em.query(`INSERT INTO probe.product (id, title) VALUES ($1, NULL)`, [AGGREGATE_ID]);
      }),
    ).rejects.toThrow(/null value/);

    expect(await count('platform.outbox_event')).toBe(0);
  });

  it('should leave no domain row when the append itself fails', async () => {
    await expect(
      dataSource.transaction(async (em) => {
        await em.query(`INSERT INTO probe.product (id, title) VALUES ($1, 'Kettle')`, [AGGREGATE_ID]);
        await outbox.append(event({ eventVersion: 0 }), em); // rejected by the pure builder
      }),
    ).rejects.toThrow('eventVersion');

    expect(await count('probe.product')).toBe(0);
  });

  it('should refuse an append with no open transaction rather than auto-commit it', async () => {
    await expect(outbox.append(event(), dataSource.manager)).rejects.toBeInstanceOf(OutboxTransactionRequiredError);
    await expect(outbox.append(event(), {})).rejects.toBeInstanceOf(OutboxTransactionRequiredError);

    expect(await count('platform.outbox_event')).toBe(0);
  });

  it('should write several events of one transaction in order, sharing the partition key of their aggregate', async () => {
    await dataSource.transaction(async (em) => {
      await outbox.append(event({ eventType: 'a' }), em);
      await outbox.append(event({ eventType: 'b' }), em);
    });

    const rows = await dataSource.query<Array<{ event_type: string; key: string }>>(
      'SELECT event_type, key FROM platform.outbox_event ORDER BY id',
    );
    expect(rows.map((r) => r.event_type)).toEqual(['a', 'b']);
    expect(new Set(rows.map((r) => r.key))).toEqual(new Set([AGGREGATE_ID]));
  });

  it('should store a JSON payload that survives the round trip untouched, money as a string', async () => {
    await dataSource.transaction(async (em) => {
      await outbox.append(event({ payload: { unit_price: '99.9900', currency: 'USD', nested: { a: [1, 2] } } }), em);
    });

    const rows = await dataSource.query<Array<{ payload: unknown }>>('SELECT payload FROM platform.outbox_event');
    expect(rows[0]?.payload).toEqual({ unit_price: '99.9900', currency: 'USD', nested: { a: [1, 2] } });
  });
});
