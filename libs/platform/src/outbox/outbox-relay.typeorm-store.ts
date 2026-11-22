import { Injectable, Logger } from '@nestjs/common';
import { DataSource, type QueryRunner } from 'typeorm';

import type {
  BackoffPolicy,
  ClaimedOutboxRow,
  ClaimResult,
  IOutboxRelayStore,
  OutboxBacklog,
  OutboxClaim,
} from './outbox-relay.types';

/** Key of the relay's advisory lock, hashed with `hashtext` as every other job (cleanup-jobs.md). */
export const OUTBOX_RELAY_LOCK_KEY = 'outbox-relay';

/** SQL mirror of `backoffDelayMs` in apps/workers: base * 2^(attempts-1), capped (exponent clamped). */
const backoffMs = (alias: string): string =>
  `LEAST($3::float8, $2::float8 * power(2, LEAST(${alias}.attempt_count - 1, 30)))`;
const elapsedMs = (alias: string): string => `(EXTRACT(EPOCH FROM (now() - ${alias}.updated_at)) * 1000)`;
/**
 * A row is backing off only after a failure (attempt_count > 0): `updated_at` of a NEW row is
 * written by the app clock, and `now() - updated_at` can be negative under clock skew, which must
 * never hold a new event back. A retry row's `updated_at` is the database's own now().
 */
const inBackoff = (alias: string): string => `(${alias}.attempt_count > 0 AND ${elapsedMs(alias)} < ${backoffMs(alias)})`;

/**
 * The claim. Measured on 100k PENDING rows over 10k keys with 1,092 FAILED heads blocking 30k of
 * them and 200k PUBLISHED rows (npm run outbox:explain-claim): 250 ms and 124,847 buffers when the
 * FAILED test was a per-candidate probe (every blocked row at the head of ix_outbox_event_pending
 * paid an index lookup), 11 ms and 1,459 buffers as written here.
 *
 * The FAILED keys are computed ONCE per pass from ix_outbox_event_failed (a hashed set, one row per
 * key) and every PENDING row of such a key is skipped by a hash probe. That quarantines the whole
 * key until it is re-driven, which is also what the ordering rule asks for: a FAILED row of an
 * aggregate must not be overtaken. The per-candidate probe remains only for the other half of the
 * rule, an EARLIER row of the same key still backing off, which touches only rows with attempt_count > 0.
 */
// $1 limit, $2 base ms, $3 max ms.
export const OUTBOX_CLAIM_SQL = `
  WITH failed_keys AS MATERIALIZED (
    SELECT DISTINCT key FROM platform.outbox_event WHERE publication_status = 'FAILED')
  SELECT e.id, e.key, e.topic, e.event_type, e.event_version, e.payload, e.correlation_id,
         e.occurred_at, e.attempt_count
    FROM platform.outbox_event e
   WHERE e.publication_status = 'PENDING'
     AND NOT ${inBackoff('e')}
     AND e.key NOT IN (SELECT key FROM failed_keys)
     AND NOT EXISTS (
           SELECT 1 FROM platform.outbox_event b
            WHERE b.key = e.key
              AND b.publication_status = 'PENDING'
              AND b.attempt_count > 0
              AND (b.created_at, b.id) < (e.created_at, e.id)
              AND ${elapsedMs('b')} < ${backoffMs('b')})
   ORDER BY e.created_at, e.id
   LIMIT $1
   FOR UPDATE OF e SKIP LOCKED`;

// CTE + SELECT so the driver returns rows (a bare UPDATE returns a [rows, count] tuple).
const MARK_PUBLISHED_SQL = `
  WITH u AS (
    UPDATE platform.outbox_event
       SET publication_status = 'PUBLISHED', published_at = now(), updated_at = clock_timestamp(),
           attempt_count = attempt_count + 1
     WHERE id = $1 AND publication_status = 'PENDING'
    RETURNING id)
  SELECT count(*)::int AS n FROM u`;

// updated_at is clock_timestamp(), not now(): now() is the START of the transaction, and a relay
// pass holds its claim transaction open for up to the pass deadline. A failure recorded late in a
// pass would otherwise be stamped with the pass's start, so its backoff would begin that much too
// early and a retry could be due immediately. The claim query reads `now() - updated_at`, which is
// the same database clock, so the f45e484 skew behaviour (a NEW row is never held back) is unchanged.
const RECORD_FAILURE_SQL = `
  WITH u AS (
    UPDATE platform.outbox_event
       SET attempt_count = $2, updated_at = clock_timestamp(),
           publication_status = (CASE WHEN $3::boolean THEN 'FAILED' ELSE 'PENDING' END)::platform.outbox_publication_status
     WHERE id = $1 AND publication_status = 'PENDING'
    RETURNING id)
  SELECT count(*)::int AS n FROM u`;

/**
 * Four scalar subqueries, each served by a partial index (ix_outbox_event_pending / _failed), so
 * the health probe never aggregates the whole table. Ages are clamped at 0: `created_at` is written
 * by the app clock and can be ahead of the database's.
 */
/**
 * A count is capped at this many rows: counting a backlog of millions on every health call would be a
 * scan the probe cannot afford exactly when the relay is behind and the probe matters most. Above the
 * cap the figure reads CAP and `pendingCountCapped` / `failedCountCapped` is true ("100000+").
 */
export const BACKLOG_COUNT_CAP = 100_000;

const BACKLOG_SQL = `
  SELECT
    (SELECT count(*) FROM (SELECT 1 FROM platform.outbox_event WHERE publication_status = 'PENDING' LIMIT ${BACKLOG_COUNT_CAP + 1}) c)::int AS pending_count,
    (SELECT count(*) FROM (SELECT 1 FROM platform.outbox_event WHERE publication_status = 'FAILED' LIMIT ${BACKLOG_COUNT_CAP + 1}) c)::int AS failed_count,
    GREATEST(COALESCE((SELECT EXTRACT(EPOCH FROM (now() - created_at)) * 1000
                         FROM platform.outbox_event WHERE publication_status = 'PENDING'
                        ORDER BY created_at, id LIMIT 1), 0), 0)::float8 AS oldest_pending_age_ms,
    GREATEST(COALESCE((SELECT EXTRACT(EPOCH FROM (now() - updated_at)) * 1000
                         FROM platform.outbox_event WHERE publication_status = 'FAILED'
                        ORDER BY updated_at LIMIT 1), 0), 0)::float8 AS oldest_failed_age_ms`;

interface PostgresRunner {
  releasePostgresConnection?: (error?: Error) => Promise<void>;
}

/**
 * TypeORM adapter for the relay port. One dedicated connection per pass holds the claim
 * transaction AND a transaction-scoped advisory lock (`pg_try_advisory_xact_lock`). Both end with
 * the transaction, commit or rollback, so no lock can outlive a pass or return to the pool: if the
 * process dies, Postgres drops the connection and rolls back, releasing row locks and the lock.
 */
@Injectable()
export class OutboxRelayTypeOrmStore implements IOutboxRelayStore {
  private readonly logger = new Logger(OutboxRelayTypeOrmStore.name);

  constructor(private readonly dataSource: DataSource) {}

  async claimBatch<T>(limit: number, backoff: BackoffPolicy, fn: (claim: OutboxClaim) => Promise<T>): Promise<ClaimResult<T>> {
    const runner = this.dataSource.createQueryRunner();
    let poisoned: Error | undefined;
    try {
      await runner.connect();
      await runner.startTransaction();
      try {
        const lock = await rows<{ acquired: boolean }>(runner, 'SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired', [
          OUTBOX_RELAY_LOCK_KEY,
        ]);
        if (lock[0]?.acquired !== true) {
          await runner.rollbackTransaction();
          return { acquired: false };
        }
        const claimed = await rows<ClaimedOutboxRow>(runner, OUTBOX_CLAIM_SQL, [limit, backoff.baseMs, backoff.maxMs]);
        const result = await fn(this.buildClaim(runner, claimed));
        await runner.commitTransaction();
        return { acquired: true, result };
      } catch (error) {
        poisoned = await this.rollbackQuietly(runner);
        throw error;
      }
    } finally {
      await this.release(runner, poisoned);
    }
  }

  async backlog(): Promise<OutboxBacklog> {
    const result = await this.dataSource.query<
      Array<{ pending_count: number; failed_count: number; oldest_pending_age_ms: number; oldest_failed_age_ms: number }>
    >(BACKLOG_SQL);
    const row = result[0];
    return {
      pendingCount: Math.min(row?.pending_count ?? 0, BACKLOG_COUNT_CAP),
      pendingCountCapped: (row?.pending_count ?? 0) > BACKLOG_COUNT_CAP,
      failedCount: Math.min(row?.failed_count ?? 0, BACKLOG_COUNT_CAP),
      failedCountCapped: (row?.failed_count ?? 0) > BACKLOG_COUNT_CAP,
      oldestPendingAgeMs: Math.max(0, Math.round(row?.oldest_pending_age_ms ?? 0)),
      oldestFailedAgeMs: Math.max(0, Math.round(row?.oldest_failed_age_ms ?? 0)),
    };
  }

  private buildClaim(runner: QueryRunner, claimedRows: ClaimedOutboxRow[]): OutboxClaim {
    const changed = async (sql: string, params: unknown[]): Promise<boolean> => {
      const result = await rows<{ n: number }>(runner, sql, params);
      return (result[0]?.n ?? 0) > 0;
    };
    return {
      rows: claimedRows,
      markPublished: (id) => changed(MARK_PUBLISHED_SQL, [id]),
      recordFailure: (id, attemptCount, terminal) => changed(RECORD_FAILURE_SQL, [id, attemptCount, terminal]),
    };
  }

  /** Returns the error when the rollback itself failed: the connection's state is then unknown. */
  private async rollbackQuietly(runner: QueryRunner): Promise<Error | undefined> {
    if (!runner.isTransactionActive) {
      return undefined;
    }
    try {
      await runner.rollbackTransaction();
      return undefined;
    } catch (error) {
      // A killed relay's connection is already gone and Postgres has rolled back for us.
      this.logger.warn({ message: 'outbox relay rollback failed', context: { error: errorText(error) } });
      return error instanceof Error ? error : new Error(errorText(error));
    }
  }

  /**
   * A connection whose rollback failed may still hold an open transaction, and with it row locks:
   * it is destroyed (released with an error, which makes the pool discard it) rather than reused.
   */
  private async release(runner: QueryRunner, poisoned: Error | undefined): Promise<void> {
    try {
      const destroy = (runner as unknown as PostgresRunner).releasePostgresConnection;
      if (poisoned !== undefined && typeof destroy === 'function') {
        await destroy.call(runner, poisoned);
      } else {
        await runner.release();
      }
    } catch (error) {
      this.logger.warn({ message: 'outbox relay release failed', context: { error: errorText(error) } });
    }
  }
}

/** QueryRunner.query is untyped (any); this is the one place the row shape is asserted. */
async function rows<T>(runner: QueryRunner, sql: string, params: unknown[]): Promise<T[]> {
  return (await runner.query(sql, params)) as T[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
