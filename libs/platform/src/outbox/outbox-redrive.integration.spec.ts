import { DataSource } from 'typeorm';


import { redriveFailedOutbox } from './outbox-redrive';
import { OutboxService } from './outbox.service';
import { startTestDatabase, type TestDatabase } from '../../../../tools/test-db';

jest.setTimeout(180_000);

const aggregateId = (n: number): string => `019268ab-0000-7000-8000-${String(n).padStart(12, '0')}`;

interface RowState {
  publication_status: string;
  attempt_count: number;
  updated_at: Date;
  published_at: Date | null;
}

describe('redriveFailedOutbox (real Postgres, real migrations)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
  });

  afterAll(async () => {
    await dataSource.destroy();
    await db.stop();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE platform.outbox_event');
  });

  /** Seeds one row per topic name and returns ids in order; every row is FAILED with attempts spent. */
  async function seedFailed(topics: string[]): Promise<string[]> {
    const outbox = new OutboxService();
    await dataSource.transaction(async (em) => {
      for (const [index, topic] of topics.entries()) {
        await outbox.append(
          {
            aggregateType: 'catalog.product',
            aggregateId: aggregateId(index + 1),
            topic,
            eventType: topic,
            eventVersion: 1,
            payload: { index },
            correlationId: '019268ab-0000-7000-8000-0000000000aa',
          },
          em,
        );
      }
    });
    await dataSource.query(
      "UPDATE platform.outbox_event SET publication_status = 'FAILED', attempt_count = 10, updated_at = now() - interval '1 day'",
    );
    const rows = await dataSource.query<Array<{ id: string }>>('SELECT id FROM platform.outbox_event ORDER BY created_at, id');
    return rows.map((r) => r.id);
  }

  const row = async (id: string): Promise<RowState> => {
    const rows = await dataSource.query<RowState[]>(
      'SELECT publication_status, attempt_count, updated_at, published_at FROM platform.outbox_event WHERE id = $1',
      [id],
    );
    return rows[0] ?? { publication_status: 'MISSING', attempt_count: -1, updated_at: new Date(0), published_at: null };
  };

  it('should move every FAILED row back to PENDING with attempt_count 0 and a fresh updated_at', async () => {
    const ids = await seedFailed(['product.changed', 'offer.changed']);
    const before = Date.now();

    const result = await redriveFailedOutbox(dataSource);

    expect(result).toEqual({ dryRun: false, total: 2, byTopic: { 'product.changed': 1, 'offer.changed': 1 } });
    for (const id of ids) {
      const r = await row(id);
      expect(r).toMatchObject({ publication_status: 'PENDING', attempt_count: 0, published_at: null });
      expect(r.updated_at.getTime()).toBeGreaterThanOrEqual(before - 5_000);
    }
  });

  it('should change nothing on a dry run and report what would move', async () => {
    const ids = await seedFailed(['product.changed', 'product.changed']);

    const result = await redriveFailedOutbox(dataSource, { dryRun: true });

    expect(result).toEqual({ dryRun: true, total: 2, byTopic: { 'product.changed': 2 } });
    for (const id of ids) {
      expect(await row(id)).toMatchObject({ publication_status: 'FAILED', attempt_count: 10 });
    }
  });

  it('should honour the topic filter', async () => {
    const ids = await seedFailed(['product.changed', 'offer.changed']);

    const result = await redriveFailedOutbox(dataSource, { topic: 'offer.changed' });

    expect(result.total).toBe(1);
    expect((await row(ids[0] ?? '')).publication_status).toBe('FAILED');
    expect((await row(ids[1] ?? '')).publication_status).toBe('PENDING');
  });

  it('should honour the id filter', async () => {
    const ids = await seedFailed(['product.changed', 'product.changed']);

    const result = await redriveFailedOutbox(dataSource, { id: ids[1] });

    expect(result).toEqual({ dryRun: false, total: 1, byTopic: { 'product.changed': 1 } });
    expect((await row(ids[0] ?? '')).publication_status).toBe('FAILED');
    expect((await row(ids[1] ?? '')).publication_status).toBe('PENDING');
  });

  it('should combine the filters (both must match) and move nothing when they match no row', async () => {
    const ids = await seedFailed(['product.changed']);

    const result = await redriveFailedOutbox(dataSource, { id: ids[0], topic: 'offer.changed' });

    expect(result).toEqual({ dryRun: false, total: 0, byTopic: {} });
    expect((await row(ids[0] ?? '')).publication_status).toBe('FAILED');
  });

  it('should only ever touch FAILED rows: PENDING and PUBLISHED rows are left as they are', async () => {
    const ids = await seedFailed(['a.b', 'c.d', 'e.f']);
    await dataSource.query("UPDATE platform.outbox_event SET publication_status = 'PENDING', attempt_count = 4 WHERE id = $1", [ids[1]]);
    await dataSource.query(
      "UPDATE platform.outbox_event SET publication_status = 'PUBLISHED', published_at = now(), attempt_count = 1 WHERE id = $1",
      [ids[2]],
    );

    const result = await redriveFailedOutbox(dataSource);

    expect(result.total).toBe(1);
    expect(await row(ids[1] ?? '')).toMatchObject({ publication_status: 'PENDING', attempt_count: 4 });
    expect(await row(ids[2] ?? '')).toMatchObject({ publication_status: 'PUBLISHED', attempt_count: 1 });
  });

  it('should be idempotent: a second run finds nothing', async () => {
    await seedFailed(['product.changed']);
    await redriveFailedOutbox(dataSource);

    await expect(redriveFailedOutbox(dataSource)).resolves.toEqual({ dryRun: false, total: 0, byTopic: {} });
  });

  it('should treat hostile filter values as data (parameterised SQL), never as SQL', async () => {
    const ids = await seedFailed(['product.changed']);

    const result = await redriveFailedOutbox(dataSource, { topic: "x' OR '1'='1" });

    expect(result.total).toBe(0);
    expect((await row(ids[0] ?? '')).publication_status).toBe('FAILED');
  });
});
