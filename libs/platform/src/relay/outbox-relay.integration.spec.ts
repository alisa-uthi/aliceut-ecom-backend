import { DataSource } from 'typeorm';



import { FakePublisher, FakeSerializer } from './fakes.testing';
import { OutboxRelay } from './outbox-relay';
import type { OutboxRelaySettings } from './outbox-relay.ports';
import { startTestDatabase, type TestDatabase } from '../../../../tools/test-db';
import { WorkerStateRegistry } from '../health/worker-state.registry';
import { OutboxRelayTypeOrmStore } from '../outbox/outbox-relay.typeorm-store';
import { OutboxService } from '../outbox/outbox.service';

jest.setTimeout(240_000);

const BACKOFF = { baseMs: 500, maxMs: 60_000 };

const SETTINGS: OutboxRelaySettings = { pollIntervalMs: 20, batchSize: 50, maxAttempts: 3, retryBaseMs: 1, retryMaxMs: 5, passDeadlineMs: 10_000, backlogCacheMs: 0, missingSchemaMaxPasses: 3, stopTimeoutMs: 500 };
const CORRELATION_ID = '019268ab-0000-7000-8000-0000000000aa';
const aggregateId = (n: number): string => `019268ab-0000-7000-8000-${String(n).padStart(12, '0')}`;

describe('OutboxRelay against real Postgres (US-P-10 acceptance)', () => {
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

  /** Appends through the real OutboxService, one aggregate per event, in the caller's transaction. */
  async function seed(count: number): Promise<string[]> {
    await dataSource.transaction(async (em) => {
      for (let n = 1; n <= count; n += 1) {
        await outbox.append(
          {
            aggregateType: 'catalog.product',
            aggregateId: aggregateId(n),
            topic: 'product.changed',
            eventType: 'product.changed',
            eventVersion: 1,
            payload: { n },
            correlationId: CORRELATION_ID,
          },
          em,
        );
      }
    });
    const rows = await admin.query<Array<{ id: string }>>('SELECT id FROM platform.outbox_event ORDER BY created_at, id');
    return rows.map((r) => r.id);
  }

  const statuses = async (): Promise<Array<{ id: string; publication_status: string; attempt_count: number; published_at: Date | null }>> =>
    admin.query('SELECT id, publication_status, attempt_count, published_at FROM platform.outbox_event ORDER BY created_at, id');

  function newRelay(publisher: FakePublisher, settings: Partial<OutboxRelaySettings> = {}): OutboxRelay {
    return new OutboxRelay(
      new OutboxRelayTypeOrmStore(dataSource),
      new FakeSerializer(),
      publisher,
      { ...SETTINGS, ...settings },
      new WorkerStateRegistry(),
    );
  }

  /** Kills the Postgres backend that holds the relay's advisory lock: what a crashed process looks like to the database. */
  async function killRelayBackend(): Promise<void> {
    const holders = await admin.query<Array<{ pid: number }>>(
      `SELECT DISTINCT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()`,
    );
    expect(holders.length).toBeGreaterThan(0);
    for (const { pid } of holders) {
      await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    }
  }

  it('should publish every PENDING row and mark it PUBLISHED with published_at (happy path)', async () => {
    const ids = await seed(5);
    const publisher = new FakePublisher();

    const pass = await newRelay(publisher).runOnce();

    expect(pass).toMatchObject({ acquired: true, claimed: 5, published: 5 });
    expect(publisher.eventIds()).toEqual(ids);
    const rows = await statuses();
    expect(rows.every((r) => r.publication_status === 'PUBLISHED' && r.published_at instanceof Date && r.attempt_count === 1)).toBe(true);
  });

  it('should key every message by its aggregate id and send the envelope the consumers dedupe on', async () => {
    const [id] = await seed(1);
    const publisher = new FakePublisher();

    await newRelay(publisher).runOnce();

    expect(publisher.sent[0]?.key).toBe(aggregateId(1));
    expect(JSON.parse(publisher.sent[0]?.value.toString('utf8') ?? '{}')).toEqual({
      event_id: id,
      event_type: 'product.changed',
      event_version: 1,
      occurred_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*\.\d{3}Z$/) as string,
      correlation_id: CORRELATION_ID,
      payload: { n: 1 },
    });
  });

  describe('crash simulation: kill the relay between claim and publish', () => {
    it('should deliver every event after a fresh relay takes over: published status exactly once, Kafka at least once', async () => {
      const ids = await seed(10);

      // Relay A claims all ten and its Postgres backend is terminated while the fifth is being sent: the
      // broker acknowledges that fifth message, then the status update fails on the dead connection.
      const crashing = new FakePublisher();
      crashing.beforeSend = async (_message, count): Promise<void> => {
        if (count === 5) {
          await killRelayBackend();
        }
      };
      await expect(newRelay(crashing).runOnce()).rejects.toThrow();

      // The claim transaction died with the connection: nothing is marked, so nothing is lost.
      expect((await statuses()).map((r) => r.publication_status)).toEqual(Array(10).fill('PENDING'));
      expect(crashing.sent.length).toBe(5); // acknowledged by the broker, never marked PUBLISHED

      // A fresh relay (a restart) must find the advisory lock free and deliver everything.
      const fresh = new FakePublisher();
      const pass = await newRelay(fresh).runOnce();
      expect(pass).toMatchObject({ acquired: true, claimed: 10, published: 10 });

      const rows = await statuses();
      expect(rows.map((r) => r.publication_status)).toEqual(Array(10).fill('PUBLISHED'));
      expect(rows.every((r) => r.published_at !== null)).toBe(true);

      // At-least-once on the wire: every event arrived, the five sent before the crash arrived twice,
      // and the duplicates carry the same event_id so consumer dedupe absorbs them.
      const delivered = [...crashing.eventIds(), ...fresh.eventIds()];
      expect(new Set(delivered)).toEqual(new Set(ids));
      expect(fresh.eventIds()).toEqual(ids);
      expect(delivered.length).toBe(15);
      expect(delivered.filter((id) => id === ids[0])).toHaveLength(2);
    });

    it('should hand the single-publisher lock back after the crash, not strand it', async () => {
      await seed(3);
      const crashing = new FakePublisher();
      crashing.beforeSend = async (): Promise<void> => killRelayBackend();
      await expect(newRelay(crashing).runOnce()).rejects.toThrow();

      const locks = await admin.query<Array<{ n: string }>>(
        `SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()`,
      );

      expect(Number(locks[0]?.n)).toBe(0);
    });

    it('should recover through the polling loop on its own after a pass is killed mid-batch', async () => {
      const ids = await seed(6);
      const publisher = new FakePublisher();
      let killed = false;
      publisher.beforeSend = async (): Promise<void> => {
        if (!killed) {
          killed = true;
          await killRelayBackend();
        }
      };
      const relay = newRelay(publisher);

      relay.start();
      await waitFor(async () => (await statuses()).every((r) => r.publication_status === 'PUBLISHED'));
      await relay.stop();

      expect(new Set(publisher.eventIds())).toEqual(new Set(ids));
    });
  });

  describe('a PUBLISHED row is never published again', () => {
    it('should not resend rows across any number of later passes', async () => {
      await seed(4);
      const publisher = new FakePublisher();
      const relay = newRelay(publisher);

      await relay.runOnce();
      const afterFirst = publisher.sent.length;
      for (let i = 0; i < 5; i += 1) {
        await relay.runOnce();
      }

      expect(afterFirst).toBe(4);
      expect(publisher.sent).toHaveLength(4);
      expect((await statuses()).every((r) => r.attempt_count === 1)).toBe(true);
    });

    it('should not resend a row another relay already marked PUBLISHED, and a fresh relay only sends the rest', async () => {
      const ids = await seed(3);
      await admin.query(`UPDATE platform.outbox_event SET publication_status = 'PUBLISHED', published_at = now() WHERE id = $1`, [ids[0]]);
      const publisher = new FakePublisher();

      await newRelay(publisher).runOnce();

      expect(publisher.eventIds()).toEqual([ids[1], ids[2]]);
    });

    it('should refuse to flip a row that is no longer PENDING (guarded update)', async () => {
      const ids = await seed(1);
      const store = new OutboxRelayTypeOrmStore(dataSource);

      const outcome = await store.claimBatch(10, BACKOFF, async (claim) => {
        // Another actor publishes it behind the claim's back? Not possible under the row lock; so mark twice.
        const first = await claim.markPublished(ids[0] ?? '');
        const second = await claim.markPublished(ids[0] ?? '');
        const failure = await claim.recordFailure(ids[0] ?? '', 9, true);
        return { first, second, failure };
      });

      expect(outcome).toEqual({ acquired: true, result: { first: true, second: false, failure: false } });
      expect((await statuses())[0]).toMatchObject({ publication_status: 'PUBLISHED', attempt_count: 1 });
    });
  });

  describe('concurrency', () => {
    it('should let only one of two simultaneous relays publish (advisory lock), with no duplicate send', async () => {
      const ids = await seed(8);
      const slow = new FakePublisher();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      slow.beforeSend = async (): Promise<void> => gate;
      const second = new FakePublisher();

      const first = newRelay(slow).runOnce();
      // Relay A is parked mid-batch once it holds the advisory lock.
      await waitFor(async () => {
        const held = await admin.query<Array<{ n: string }>>(
          "SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()",
        );
        return Number(held[0]?.n) > 0;
      });
      const contender = await newRelay(second).runOnce();
      release();
      const firstPass = await first;

      expect(contender.acquired).toBe(false);
      expect(second.sent).toEqual([]);
      expect(firstPass.published).toBe(8);
      expect(slow.eventIds()).toEqual(ids);
    });
  });

  describe('clock skew between the app and the database', () => {
    it('should publish brand-new rows whose Node-written timestamps are 10 s ahead of the DB clock', async () => {
      const ids = await seed(6);
      await admin.query(
        "UPDATE platform.outbox_event SET created_at = now() + interval '10 seconds', updated_at = now() + interval '10 seconds'",
      );
      const publisher = new FakePublisher();

      const pass = await newRelay(publisher).runOnce();

      expect(pass).toMatchObject({ claimed: 6, published: 6, deferred: 0 });
      expect(publisher.eventIds()).toEqual(ids);
      expect((await statuses()).every((r) => r.publication_status === 'PUBLISHED')).toBe(true);
    });

    it('should still honour the backoff of a retry row, whose updated_at is the DB clock', async () => {
      const [id] = await seed(1);
      const publisher = new FakePublisher();
      publisher.failFor.set(id ?? '', new Error('broker refused the message'));
      const relay = newRelay(publisher, { retryBaseMs: 60_000, retryMaxMs: 60_000 });
      await relay.runOnce(); // attempt 1 fails; updated_at = DB now()
      publisher.failFor.clear();

      const early = await relay.runOnce();

      expect(early).toMatchObject({ claimed: 0, published: 0 }); // hidden by the claim query, no slot used
      expect(publisher.sent).toEqual([]);
    });

    it('should never report a negative oldest-pending age for future-dated rows', async () => {
      await seed(2);
      await admin.query("UPDATE platform.outbox_event SET created_at = now() + interval '10 seconds'");

      const backlog = await new OutboxRelayTypeOrmStore(dataSource).backlog();

      expect(backlog.pendingCount).toBe(2);
      expect(backlog.oldestPendingAgeMs).toBe(0);
    });
  });

  describe('failures', () => {
    it('should record attempt_count on a failed publish, retry after backoff, then publish', async () => {
      const [id] = await seed(1);
      const publisher = new FakePublisher();
      publisher.failFor.set(id ?? '', new Error('broker refused the message'));
      const relay = newRelay(publisher);

      const failed = await relay.runOnce();
      expect(failed).toMatchObject({ failed: 1, published: 0 });
      expect((await statuses())[0]).toMatchObject({ publication_status: 'PENDING', attempt_count: 1 });

      publisher.failFor.clear();
      await new Promise((resolve) => setTimeout(resolve, 20)); // past the 1 ms backoff
      const ok = await relay.runOnce();

      expect(ok.published).toBe(1);
      expect((await statuses())[0]).toMatchObject({ publication_status: 'PUBLISHED', attempt_count: 2 });
    });

    it('should move a row to FAILED when the attempt budget is spent, and then leave it alone', async () => {
      const [id] = await seed(1);
      const publisher = new FakePublisher();
      publisher.failFor.set(id ?? '', new Error('broker refused the message'));
      const relay = newRelay(publisher, { maxAttempts: 2 });

      await relay.runOnce();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const last = await relay.runOnce();
      const later = await relay.runOnce();

      expect(last).toMatchObject({ exhausted: 1 });
      expect(later.claimed).toBe(0);
      expect((await statuses())[0]).toMatchObject({ publication_status: 'FAILED', attempt_count: 2 });
    });

    it('should report the backlog the health check and gauges read', async () => {
      const ids = await seed(3);
      await admin.query(`UPDATE platform.outbox_event SET publication_status = 'FAILED' WHERE id = $1`, [ids[0]]);
      await admin.query(`UPDATE platform.outbox_event SET created_at = now() - interval '10 seconds' WHERE id = $1`, [ids[1]]);

      const backlog = await new OutboxRelayTypeOrmStore(dataSource).backlog();

      expect(backlog.pendingCount).toBe(2);
      expect(backlog.failedCount).toBe(1);
      expect(backlog.oldestPendingAgeMs).toBeGreaterThanOrEqual(9_000);
    });

    it('should report an empty outbox as zero lag', async () => {
      await expect(new OutboxRelayTypeOrmStore(dataSource).backlog()).resolves.toEqual({
        pendingCount: 0,
        pendingCountCapped: false,
        failedCount: 0,
        failedCountCapped: false,
        oldestPendingAgeMs: 0,
        oldestFailedAgeMs: 0,
      });
    });
  });
});

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error('condition not met in time');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
