import type { DataSource, QueryRunner } from 'typeorm';

import { OutboxRelayTypeOrmStore } from './outbox-relay.typeorm-store';

const BACKOFF = { baseMs: 500, maxMs: 60_000 };

interface FakeRunner {
  runner: QueryRunner;
  queries: Array<{ sql: string; params: unknown[] | undefined }>;
  events: string[];
  releasePostgresConnection: jest.Mock;
}

/**
 * A QueryRunner double that records what the store does. `answer` maps a statement to its rows;
 * `failRollback` simulates a connection that died before the rollback could be sent.
 */
function fakeRunner(options: {
  lockAcquired?: boolean;
  claimRows?: unknown[];
  failRollback?: boolean;
  releaseNeverDefined?: boolean;
}): FakeRunner {
  const queries: FakeRunner['queries'] = [];
  const events: string[] = [];
  const releasePostgresConnection = jest.fn().mockResolvedValue(undefined);
  let active = false;
  const runner = {
    get isTransactionActive(): boolean {
      return active;
    },
    connect: jest.fn().mockImplementation(() => {
      events.push('connect');
      return Promise.resolve();
    }),
    startTransaction: jest.fn().mockImplementation(() => {
      events.push('begin');
      active = true;
      return Promise.resolve();
    }),
    commitTransaction: jest.fn().mockImplementation(() => {
      events.push('commit');
      active = false;
      return Promise.resolve();
    }),
    rollbackTransaction: jest.fn().mockImplementation(() => {
      events.push('rollback');
      if (options.failRollback) {
        return Promise.reject(new Error('Connection terminated unexpectedly'));
      }
      active = false;
      return Promise.resolve();
    }),
    release: jest.fn().mockImplementation(() => {
      events.push('release');
      return Promise.resolve();
    }),
    query: jest.fn().mockImplementation((sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      if (sql.includes('pg_try_advisory_xact_lock')) {
        return Promise.resolve([{ acquired: options.lockAcquired ?? true }]);
      }
      if (sql.includes('FOR UPDATE OF e SKIP LOCKED')) {
        return Promise.resolve(options.claimRows ?? []);
      }
      return Promise.resolve([{ n: 1 }]);
    }),
    ...(options.releaseNeverDefined ? {} : { releasePostgresConnection }),
  } as unknown as QueryRunner;
  return { runner, queries, events, releasePostgresConnection };
}

function storeWith(fake: FakeRunner, backlogRows?: unknown[]): OutboxRelayTypeOrmStore {
  const dataSource = {
    createQueryRunner: () => fake.runner,
    query: jest.fn().mockResolvedValue(backlogRows ?? []),
  } as unknown as DataSource;
  return new OutboxRelayTypeOrmStore(dataSource);
}

const ROW = {
  id: '019268ab-0000-7000-8000-000000000001',
  key: 'k',
  topic: 't',
  event_type: 'e',
  event_version: 1,
  payload: {},
  correlation_id: 'c',
  occurred_at: new Date(),
  attempt_count: 0,
};

describe('OutboxRelayTypeOrmStore (unit, fake query runner)', () => {
  describe('claimBatch', () => {
    it('should take a transaction-scoped advisory lock inside the claim transaction, then claim with SKIP LOCKED', async () => {
      const fake = fakeRunner({ claimRows: [ROW] });

      const outcome = await storeWith(fake).claimBatch(5, BACKOFF, (claim) => Promise.resolve(claim.rows.length));

      expect(outcome).toEqual({ acquired: true, result: 1 });
      expect(fake.events).toEqual(['connect', 'begin', 'commit', 'release']);
      expect(fake.queries[0]?.sql).toContain('pg_try_advisory_xact_lock');
      expect(fake.queries[1]?.sql).toContain('FOR UPDATE OF e SKIP LOCKED');
      expect(fake.queries[1]?.params).toEqual([5, 500, 60_000]);
    });

    it('should never use a session-level advisory lock, which could outlive a pooled connection (C1)', async () => {
      const fake = fakeRunner({});

      await storeWith(fake).claimBatch(5, BACKOFF, () => Promise.resolve());

      const sql = fake.queries.map((q) => q.sql).join('\n');
      expect(sql).not.toMatch(/pg_advisory_lock|pg_try_advisory_lock\(|pg_advisory_unlock/);
    });

    it('should roll back and report acquired:false, without running the callback, when another relay holds the lock', async () => {
      const fake = fakeRunner({ lockAcquired: false });
      const callback = jest.fn();

      const outcome = await storeWith(fake).claimBatch(5, BACKOFF, callback);

      expect(outcome).toEqual({ acquired: false });
      expect(callback).not.toHaveBeenCalled();
      expect(fake.events).toEqual(['connect', 'begin', 'rollback', 'release']);
    });

    it('should roll back and rethrow when the callback fails, and release the connection normally', async () => {
      const fake = fakeRunner({ claimRows: [ROW] });

      await expect(storeWith(fake).claimBatch(5, BACKOFF, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');

      expect(fake.events).toEqual(['connect', 'begin', 'rollback', 'release']);
      expect(fake.releasePostgresConnection).not.toHaveBeenCalled();
    });

    it('should DESTROY the connection, not return it to the pool, when the rollback itself fails (C1)', async () => {
      const fake = fakeRunner({ failRollback: true });

      await expect(storeWith(fake).claimBatch(5, BACKOFF, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');

      expect(fake.releasePostgresConnection).toHaveBeenCalledTimes(1);
      expect(fake.releasePostgresConnection.mock.calls[0]?.[0]).toBeInstanceOf(Error);
      expect(fake.events).not.toContain('release');
    });

    it('should fall back to a normal release when the driver offers no destroy hook', async () => {
      const fake = fakeRunner({ failRollback: true, releaseNeverDefined: true });

      await expect(storeWith(fake).claimBatch(5, BACKOFF, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');

      expect(fake.events).toContain('release');
    });

    it('should not hide the original error when release itself fails', async () => {
      const fake = fakeRunner({});
      (fake.runner.release as jest.Mock).mockRejectedValue(new Error('release failed'));

      await expect(storeWith(fake).claimBatch(5, BACKOFF, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    });

    it('should give the callback guarded status updates that report whether a PENDING row changed', async () => {
      const fake = fakeRunner({ claimRows: [ROW] });
      (fake.runner.query as jest.Mock).mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_xact_lock')) return Promise.resolve([{ acquired: true }]);
        if (sql.includes('SKIP LOCKED')) return Promise.resolve([ROW]);
        return Promise.resolve([{ n: sql.includes('PUBLISHED') ? 1 : 0 }]);
      });

      const outcome = await storeWith(fake).claimBatch(5, BACKOFF, async (claim) => ({
        published: await claim.markPublished(ROW.id),
        failed: await claim.recordFailure(ROW.id, 2, false),
      }));

      expect(outcome).toEqual({ acquired: true, result: { published: true, failed: false } });
    });

    it('should stamp retry bookkeeping with clock_timestamp(), not the transaction start (item 9)', async () => {
      const fake = fakeRunner({ claimRows: [ROW] });

      await storeWith(fake).claimBatch(5, BACKOFF, async (claim) => {
        await claim.markPublished(ROW.id);
        await claim.recordFailure(ROW.id, 1, false);
      });

      const updates = fake.queries.map((q) => q.sql).filter((sql) => sql.includes('UPDATE platform.outbox_event'));
      expect(updates).toHaveLength(2);
      for (const sql of updates) {
        expect(sql).toContain('updated_at = clock_timestamp()');
        expect(sql).not.toMatch(/updated_at = now\(\)/);
      }
    });

    it('should apply the backoff in SQL only to rows that have already failed, so a new row is never deferred (clock skew)', async () => {
      const fake = fakeRunner({});

      await storeWith(fake).claimBatch(5, BACKOFF, () => Promise.resolve());

      const claimSql = fake.queries[1]?.sql ?? '';
      expect(claimSql).toContain('e.attempt_count > 0 AND');
      expect(claimSql).toContain('b.attempt_count > 0'); // an earlier row only blocks its key while it is itself backing off
    });

    it('should take the FAILED keys once per claim as a hashed set, not probe for a FAILED row per candidate (item 3)', async () => {
      const fake = fakeRunner({});

      await storeWith(fake).claimBatch(5, BACKOFF, () => Promise.resolve());

      const claimSql = fake.queries[1]?.sql ?? '';
      expect(claimSql).toContain('WITH failed_keys AS MATERIALIZED (');
      expect(claimSql).toContain("SELECT DISTINCT key FROM platform.outbox_event WHERE publication_status = 'FAILED'");
      expect(claimSql).toContain('e.key NOT IN (SELECT key FROM failed_keys)');
      // The per-candidate probe must not look for FAILED rows any more: that was the 250 ms plan.
      expect(claimSql).not.toMatch(/b\.publication_status = 'FAILED'/);
    });
  });

  describe('backlog', () => {
    it('should map the counts and ages, rounding and clamping the ages at zero', async () => {
      const fake = fakeRunner({});
      const rows = [{ pending_count: 4, failed_count: 2, oldest_pending_age_ms: 1234.6, oldest_failed_age_ms: -50 }];

      await expect(storeWith(fake, rows).backlog()).resolves.toEqual({
        pendingCount: 4,
        pendingCountCapped: false,
        failedCount: 2,
        failedCountCapped: false,
        oldestPendingAgeMs: 1235,
        oldestFailedAgeMs: 0,
      });
    });

    it('should cap a count at 100000 and say so, instead of reporting a number it never counted', async () => {
      const rows = [{ pending_count: 100_001, failed_count: 100_000, oldest_pending_age_ms: 5, oldest_failed_age_ms: 5 }];

      const backlog = await storeWith(fakeRunner({}), rows).backlog();

      expect(backlog).toMatchObject({ pendingCount: 100_000, pendingCountCapped: true, failedCount: 100_000, failedCountCapped: false });
    });

    it('should bound both counts in SQL with a LIMIT, so the probe never scans a huge backlog', async () => {
      const query = jest.fn().mockResolvedValue([]);
      await new OutboxRelayTypeOrmStore({ query } as unknown as DataSource).backlog();

      const sql = String(query.mock.calls[0]?.[0]);
      expect(sql).toContain('LIMIT 100001');
      expect(sql.match(/LIMIT 100001/g)).toHaveLength(2);
    });

    it('should report zeros when the query returns no row', async () => {
      await expect(storeWith(fakeRunner({}), []).backlog()).resolves.toEqual({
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
