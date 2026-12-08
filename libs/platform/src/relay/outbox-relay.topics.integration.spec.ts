import { DataSource } from 'typeorm';

import { FakePublisher, FakeSerializer } from './fakes.testing';
import { OutboxRelay } from './outbox-relay';
import type { OutboxRelaySettings } from './outbox-relay.ports';
import { startTestDatabase, type TestDatabase } from '../../../../tools/test-db';
import { EventSchemaMissingError } from '../errors/platform-errors';
import { WorkerStateRegistry } from '../health/worker-state.registry';
import { OutboxRelayTypeOrmStore } from '../outbox/outbox-relay.typeorm-store';
import { OutboxService } from '../outbox/outbox.service';



jest.setTimeout(240_000);

const SETTINGS: OutboxRelaySettings = {
  pollIntervalMs: 20,
  batchSize: 50,
  maxAttempts: 3,
  retryBaseMs: 1,
  retryMaxMs: 5,
  passDeadlineMs: 10_000,
  backlogCacheMs: 0,
  missingSchemaMaxPasses: 3,
  stopTimeoutMs: 500,
};
const POISON = 'poison.topic';
const aggregateId = (n: number): string => `019268ab-0000-7000-8000-${String(n).padStart(12, '0')}`;

describe('a topic with no registered schema, against real Postgres (item 1)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let admin: DataSource;
  const outbox = new OutboxService();

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    admin = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
  });

  afterAll(async () => {
    await admin.destroy();
    await dataSource.destroy();
    await db.stop();
  });

  beforeEach(async () => {
    await admin.query('TRUNCATE platform.outbox_event');
  });

  /** Appends `[aggregate number, topic]` rows in order through the real OutboxService; returns ids in order. */
  async function seed(rows: Array<[number, string]>): Promise<string[]> {
    await dataSource.transaction(async (em) => {
      for (const [n, topic] of rows) {
        await outbox.append(
          {
            aggregateType: 'catalog.product',
            aggregateId: aggregateId(n),
            topic,
            eventType: topic,
            eventVersion: 1,
            payload: { n },
            correlationId: '019268ab-0000-7000-8000-0000000000aa',
          },
          em,
        );
      }
    });
    return (await admin.query<Array<{ id: string }>>('SELECT id FROM platform.outbox_event ORDER BY created_at, id')).map((r) => r.id);
  }

  const states = async (): Promise<Array<{ id: string; topic: string; publication_status: string; attempt_count: number }>> =>
    admin.query('SELECT id, topic, publication_status, attempt_count FROM platform.outbox_event ORDER BY created_at, id');

  function relayWith(serializer: FakeSerializer, publisher: FakePublisher, settings: Partial<OutboxRelaySettings> = {}): OutboxRelay {
    return new OutboxRelay(new OutboxRelayTypeOrmStore(dataSource), serializer, publisher, { ...SETTINGS, ...settings }, new WorkerStateRegistry());
  }

  const markMissing = (serializer: FakeSerializer, ids: string[]): void => {
    for (const id of ids) {
      serializer.failFor.set(id, new EventSchemaMissingError(POISON, 'no schema registered'));
    }
  };

  it('should publish every other topic while the OLDEST rows belong to the poison topic', async () => {
    const ids = await seed([[1, POISON], [2, POISON], [3, 'product.changed'], [4, 'offer.changed'], [5, 'product.changed']]);
    const serializer = new FakeSerializer();
    markMissing(serializer, ids.slice(0, 2));
    const publisher = new FakePublisher();

    const pass = await relayWith(serializer, publisher).runOnce();

    expect(pass).toMatchObject({ published: 3, schemaMissing: 2, infrastructureFailure: false, failed: 0 });
    expect(publisher.eventIds()).toEqual(ids.slice(2));
    expect((await states()).map((r) => [r.topic === POISON ? 'poison' : 'ok', r.publication_status, r.attempt_count])).toEqual([
      ['poison', 'PENDING', 0],
      ['poison', 'PENDING', 0],
      ['ok', 'PUBLISHED', 1],
      ['ok', 'PUBLISHED', 1],
      ['ok', 'PUBLISHED', 1],
    ]);
  });

  it('should keep making progress on the other topics over many passes, without the poison rows costing an attempt', async () => {
    const ids = await seed([[1, POISON], [2, 'product.changed']]);
    const serializer = new FakeSerializer();
    markMissing(serializer, [ids[0] ?? '']);
    const publisher = new FakePublisher();
    const relay = relayWith(serializer, publisher, { missingSchemaMaxPasses: 50 });

    await relay.runOnce();
    await seed([[3, 'product.changed']]);
    await relay.runOnce();

    expect(publisher.eventIds()).toHaveLength(2);
    expect((await states())[0]).toMatchObject({ publication_status: 'PENDING', attempt_count: 0 });
  });

  it('should preserve the order of every other key', async () => {
    const ids = await seed([[1, 'product.changed'], [2, POISON], [1, 'product.changed'], [3, 'product.changed'], [1, 'product.changed']]);
    const serializer = new FakeSerializer();
    markMissing(serializer, [ids[1] ?? '']);
    const publisher = new FakePublisher();

    await relayWith(serializer, publisher).runOnce();

    expect(publisher.eventIds()).toEqual([ids[0], ids[2], ids[3], ids[4]]);
  });

  it('should not publish a later row of the poison key behind a skipped poison row', async () => {
    const ids = await seed([[1, POISON], [1, 'product.changed']]); // same aggregate: the second must wait for the first
    const serializer = new FakeSerializer();
    markMissing(serializer, [ids[0] ?? '']);
    const publisher = new FakePublisher();

    await relayWith(serializer, publisher).runOnce();

    expect(publisher.sent).toEqual([]);
  });

  it('should still stop the pass on a true outage, spending no attempt', async () => {
    const ids = await seed([[1, 'product.changed'], [2, 'product.changed'], [3, 'product.changed']]);
    const publisher = new FakePublisher();
    publisher.failFor.set(ids[1] ?? '', Object.assign(new Error('connect ECONNREFUSED'), { name: 'KafkaJSConnectionError', code: 'ECONNREFUSED' }));

    const pass = await relayWith(new FakeSerializer(), publisher).runOnce();

    expect(pass).toMatchObject({ infrastructureFailure: true, published: 1, failed: 0 });
    expect((await states()).map((r) => [r.publication_status, r.attempt_count])).toEqual([['PUBLISHED', 1], ['PENDING', 0], ['PENDING', 0]]);
  });

  it('should reach FAILED once the budget is exhausted, and then keep the poison key blocked', async () => {
    const ids = await seed([[1, POISON], [1, 'product.changed'], [2, 'product.changed']]);
    const serializer = new FakeSerializer();
    markMissing(serializer, [ids[0] ?? '']);
    const publisher = new FakePublisher();
    const relay = relayWith(serializer, publisher, { missingSchemaMaxPasses: 2, maxAttempts: 2 });

    for (let pass = 1; pass <= 12; pass += 1) {
      await relay.runOnce();
      await new Promise((resolve) => setTimeout(resolve, 8)); // past the 1-5 ms retry backoff
      if ((await states())[0]?.publication_status === 'FAILED') break;
    }

    const rows = await states();
    expect(rows[0]).toMatchObject({ publication_status: 'FAILED', attempt_count: 2 });
    expect(rows[1]?.publication_status).toBe('PENDING'); // behind the FAILED head of its key: never overtakes it
    expect(rows[2]?.publication_status).toBe('PUBLISHED'); // another key was never held up
  });
});
