import { DataSource } from 'typeorm';


import { JOB_LOCK_KEY_HASHES, OUTBOX_RELAY_LOCK_HASH } from './job-lock-keys.testing';
import { OutboxRelayTypeOrmStore, OUTBOX_RELAY_LOCK_KEY } from './outbox-relay.typeorm-store';
import { OutboxService } from './outbox.service';
import { startTestDatabase, type TestDatabase } from '../../../../tools/test-db';

jest.setTimeout(180_000);

const BACKOFF = { baseMs: 500, maxMs: 60_000 };

const aggregateId = (n: number): string => `019268ab-0000-7000-8000-${String(n).padStart(12, '0')}`;

describe('OutboxRelayTypeOrmStore (real Postgres, real migrations)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let other: DataSource;
  let store: OutboxRelayTypeOrmStore;

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    other = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    store = new OutboxRelayTypeOrmStore(dataSource);
  });

  afterAll(async () => {
    await other.destroy();
    await dataSource.destroy();
    await db.stop();
  });

  beforeEach(async () => {
    await other.query('TRUNCATE platform.outbox_event');
  });

  async function seed(count: number): Promise<string[]> {
    const outbox = new OutboxService();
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
            correlationId: '019268ab-0000-7000-8000-0000000000aa',
          },
          em,
        );
      }
    });
    const rows = await other.query<Array<{ id: string }>>('SELECT id FROM platform.outbox_event ORDER BY created_at, id');
    return rows.map((r) => r.id);
  }

  const status = async (id: string): Promise<{ publication_status: string; attempt_count: number; published_at: Date | null }> => {
    const rows = await other.query<Array<{ publication_status: string; attempt_count: number; published_at: Date | null }>>(
      'SELECT publication_status, attempt_count, published_at FROM platform.outbox_event WHERE id = $1',
      [id],
    );
    return rows[0] ?? { publication_status: 'MISSING', attempt_count: -1, published_at: null };
  };

  it('should claim the oldest PENDING rows first, up to the limit, with the fields the relay needs', async () => {
    const ids = await seed(5);

    const outcome = await store.claimBatch(3, BACKOFF, (claim) => Promise.resolve(claim.rows));

    expect(outcome.acquired).toBe(true);
    const rows = outcome.acquired ? outcome.result : [];
    expect(rows.map((r) => r.id)).toEqual(ids.slice(0, 3));
    expect(rows[0]).toMatchObject({
      key: aggregateId(1),
      topic: 'product.changed',
      event_type: 'product.changed',
      event_version: 1,
      correlation_id: '019268ab-0000-7000-8000-0000000000aa',
      attempt_count: 0,
      payload: { n: 1 },
    });
    expect(rows[0]?.occurred_at).toBeInstanceOf(Date);
  });

  it('should skip rows that are not PENDING', async () => {
    const ids = await seed(3);
    await other.query(`UPDATE platform.outbox_event SET publication_status = 'PUBLISHED', published_at = now() WHERE id = $1`, [ids[0]]);
    await other.query(`UPDATE platform.outbox_event SET publication_status = 'FAILED' WHERE id = $1`, [ids[1]]);

    const outcome = await store.claimBatch(10, BACKOFF, (claim) => Promise.resolve(claim.rows.map((r) => r.id)));

    expect(outcome).toEqual({ acquired: true, result: [ids[2]] });
  });

  it('should commit markPublished when the callback resolves, setting published_at and attempt_count', async () => {
    const [id] = await seed(1);

    await store.claimBatch(10, BACKOFF, async (claim) => {
      await claim.markPublished(id ?? '');
    });

    const row = await status(id ?? '');
    expect(row).toMatchObject({ publication_status: 'PUBLISHED', attempt_count: 1 });
    expect(row.published_at).toBeInstanceOf(Date);
  });

  it('should roll every mark back when the callback rejects', async () => {
    const ids = await seed(3);

    await expect(
      store.claimBatch(10, BACKOFF, async (claim) => {
        await claim.markPublished(ids[0] ?? '');
        await claim.markPublished(ids[1] ?? '');
        throw new Error('crash before commit');
      }),
    ).rejects.toThrow('crash before commit');

    for (const id of ids) {
      expect(await status(id)).toMatchObject({ publication_status: 'PENDING', attempt_count: 0 });
    }
  });

  it('should guard the updates: a row that is not PENDING is never rewritten', async () => {
    const [id] = await seed(1);

    const outcome = await store.claimBatch(10, BACKOFF, async (claim) => ({
      first: await claim.markPublished(id ?? ''),
      second: await claim.markPublished(id ?? ''),
      failure: await claim.recordFailure(id ?? '', 9, true),
    }));

    expect(outcome).toEqual({ acquired: true, result: { first: true, second: false, failure: false } });
    expect(await status(id ?? '')).toMatchObject({ publication_status: 'PUBLISHED', attempt_count: 1 });
  });

  it('should record a non-terminal failure as PENDING with the new attempt_count, a terminal one as FAILED', async () => {
    const ids = await seed(2);

    await store.claimBatch(10, BACKOFF, async (claim) => {
      await claim.recordFailure(ids[0] ?? '', 1, false);
      await claim.recordFailure(ids[1] ?? '', 5, true);
    });

    expect(await status(ids[0] ?? '')).toMatchObject({ publication_status: 'PENDING', attempt_count: 1 });
    expect(await status(ids[1] ?? '')).toMatchObject({ publication_status: 'FAILED', attempt_count: 5 });
  });

  it('should report acquired:false while another session holds the single-publisher lock, and not run the callback', async () => {
    await seed(1);
    const runner = other.createQueryRunner();
    await runner.connect();
    await runner.query('SELECT pg_advisory_lock(hashtext($1))', [OUTBOX_RELAY_LOCK_KEY]);
    const callback = jest.fn().mockResolvedValue(undefined);
    try {
      const outcome = await store.claimBatch(10, BACKOFF, callback);

      expect(outcome).toEqual({ acquired: false });
      expect(callback).not.toHaveBeenCalled();
    } finally {
      await runner.query('SELECT pg_advisory_unlock_all()');
      await runner.release();
    }
  });

  it('should release the lock after a pass, so the next pass acquires it again', async () => {
    await store.claimBatch(10, BACKOFF, () => Promise.resolve());
    await expect(store.claimBatch(10, BACKOFF, () => Promise.resolve('again'))).resolves.toEqual({ acquired: true, result: 'again' });

    const held = await other.query<Array<{ n: string }>>(
      `SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()`,
    );
    expect(Number(held[0]?.n)).toBe(0);
  });

  it('should release the lock after a failing pass too', async () => {
    await expect(store.claimBatch(10, BACKOFF, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');

    await expect(store.claimBatch(10, BACKOFF, () => Promise.resolve('ok'))).resolves.toEqual({ acquired: true, result: 'ok' });
  });

  it('should not block a second claim on rows the first holds (SKIP LOCKED) when the lock is not the guard', async () => {
    const ids = await seed(4);
    const runner = other.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query('SELECT id FROM platform.outbox_event WHERE id = ANY($1) FOR UPDATE', [ids.slice(0, 2)]);
    try {
      const outcome = await store.claimBatch(10, BACKOFF, (claim) => Promise.resolve(claim.rows.map((r) => r.id)));

      expect(outcome).toEqual({ acquired: true, result: ids.slice(2) });
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });

  it('should count PENDING and FAILED rows and the age of the oldest PENDING one', async () => {
    const ids = await seed(3);
    await other.query(`UPDATE platform.outbox_event SET publication_status = 'FAILED' WHERE id = $1`, [ids[0]]);
    await other.query(`UPDATE platform.outbox_event SET created_at = now() - interval '10 seconds' WHERE id = $1`, [ids[1]]);

    const backlog = await store.backlog();

    expect(backlog).toMatchObject({ pendingCount: 2, failedCount: 1 });
    expect(backlog.oldestPendingAgeMs).toBeGreaterThanOrEqual(9_000);
  });

  it('should report an empty outbox as zero lag', async () => {
    await expect(store.backlog()).resolves.toEqual({
      pendingCount: 0,
        pendingCountCapped: false,
      failedCount: 0,
        failedCountCapped: false,
      oldestPendingAgeMs: 0,
      oldestFailedAgeMs: 0,
    });
  });

  it('should report the age of the oldest FAILED row and never a negative one (future-dated updated_at)', async () => {
    const ids = await seed(2);
    await other.query("UPDATE platform.outbox_event SET publication_status = 'FAILED', updated_at = now() - interval '20 seconds' WHERE id = $1", [ids[0]]);
    await other.query("UPDATE platform.outbox_event SET publication_status = 'FAILED', updated_at = now() + interval '1 hour' WHERE id = $1", [ids[1]]);

    const backlog = await store.backlog();

    expect(backlog.failedCount).toBe(2);
    expect(backlog.oldestFailedAgeMs).toBeGreaterThanOrEqual(19_000);
  });

  describe('claimability (A2, C3)', () => {
    const sameKey = async (ids: string[]): Promise<void> => {
      await other.query('UPDATE platform.outbox_event SET key = $2 WHERE id = ANY($1)', [ids, aggregateId(99)]);
    };
    const claimIds = async (limit = 10): Promise<string[]> => {
      const outcome = await store.claimBatch(limit, BACKOFF, (claim) => Promise.resolve(claim.rows.map((r) => r.id)));
      return outcome.acquired ? outcome.result : [];
    };

    it('should never claim a row behind a FAILED row of the same key, but still claim other keys', async () => {
      const ids = await seed(3);
      await sameKey([ids[0] ?? '', ids[1] ?? '']);
      await other.query("UPDATE platform.outbox_event SET publication_status = 'FAILED', attempt_count = 3 WHERE id = $1", [ids[0]]);

      expect(await claimIds()).toEqual([ids[2]]);
    });

    it('should release the key once the FAILED row is back to PENDING, oldest first', async () => {
      const ids = await seed(2);
      await sameKey(ids);
      await other.query("UPDATE platform.outbox_event SET publication_status = 'FAILED', attempt_count = 3 WHERE id = $1", [ids[0]]);
      expect(await claimIds()).toEqual([]);

      await other.query("UPDATE platform.outbox_event SET publication_status = 'PENDING', attempt_count = 0, updated_at = now() WHERE id = $1", [ids[0]]);

      expect(await claimIds()).toEqual(ids);
    });

    it('should skip a row still inside its backoff, and the later rows of its key, without using a claim slot', async () => {
      const ids = await seed(4);
      await sameKey([ids[0] ?? '', ids[1] ?? '']);
      await other.query('UPDATE platform.outbox_event SET attempt_count = 2, updated_at = now() WHERE id = $1', [ids[0]]); // needs 1 s

      expect(await claimIds(1)).toEqual([ids[2]]); // the slot goes to a ready row, not to the waiting one
    });

    it('should claim a retry row once its backoff has elapsed', async () => {
      const [id] = await seed(1);
      await other.query("UPDATE platform.outbox_event SET attempt_count = 2, updated_at = now() - interval '5 seconds' WHERE id = $1", [id]);

      expect(await claimIds()).toEqual([id]);
    });

    it('should claim brand-new rows whose Node-written timestamps are ahead of the DB clock (clock skew)', async () => {
      const ids = await seed(3);
      await other.query("UPDATE platform.outbox_event SET created_at = now() + interval '10 seconds', updated_at = now() + interval '10 seconds'");

      expect((await claimIds()).sort()).toEqual([...ids].sort());
    });

    it('should cap the backoff at the maximum however many attempts have failed', async () => {
      const [id] = await seed(1);
      await other.query("UPDATE platform.outbox_event SET attempt_count = 500, updated_at = now() - interval '2 seconds' WHERE id = $1", [id]);
      const outcome = await store.claimBatch(10, { baseMs: 500, maxMs: 1000 }, (claim) => Promise.resolve(claim.rows.map((r) => r.id)));

      expect(outcome).toEqual({ acquired: true, result: [id] });
    });
  });

  describe('lock hygiene (C1)', () => {
    it('should hold the advisory lock only inside the pass: none remains after commit, rollback or a refused pass', async () => {
      await seed(1);
      const heldElsewhere = async (): Promise<number> =>
        Number(
          (
            await other.query<Array<{ n: string }>>(
              "SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()",
            )
          )[0]?.n,
        );

      await store.claimBatch(10, BACKOFF, () => Promise.resolve());
      expect(await heldElsewhere()).toBe(0);
      await expect(store.claimBatch(10, BACKOFF, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
      expect(await heldElsewhere()).toBe(0);
    });

    it('should keep the recorded hashtext of every lock key true, so the collision unit test is not testing fiction (C11)', async () => {
      const keys = [OUTBOX_RELAY_LOCK_KEY, ...Object.keys(JOB_LOCK_KEY_HASHES)];

      const rows = await other.query<Array<{ k: string; h: number }>>('SELECT k, hashtext(k) AS h FROM unnest($1::text[]) AS k', [keys]);

      const actual = Object.fromEntries(rows.map((r) => [r.k, r.h]));
      expect(actual).toEqual({ ...JOB_LOCK_KEY_HASHES, [OUTBOX_RELAY_LOCK_KEY]: OUTBOX_RELAY_LOCK_HASH });
    });

    it('should hold the lock while the callback runs, so a second relay is refused', async () => {
      await seed(1);
      let inner: unknown;

      await store.claimBatch(10, BACKOFF, async () => {
        inner = await new OutboxRelayTypeOrmStore(other).claimBatch(10, BACKOFF, () => Promise.resolve('never'));
      });

      expect(inner).toEqual({ acquired: false });
    });
  });
});
