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

// $1 limit, $2 base ms, $3 max ms.
const CLAIM_SQL = `
  SELECT e.id, e.key, e.topic, e.event_type, e.event_version, e.payload, e.correlation_id,
         e.occurred_at, e.attempt_count
    FROM platform.outbox_event e
   WHERE e.publication_status = 'PENDING'
     AND NOT ${inBackoff('e')}
     AND NOT EXISTS (
           SELECT 1 FROM platform.outbox_event b
            WHERE b.key = e.key
              AND b.publication_status <> 'PUBLISHED'
              AND (b.created_at, b.id) < (e.created_at, e.id)
              AND (b.publication_status = 'FAILED' OR ${inBackoff('b')}))
   ORDER BY e.created_at, e.id
   LIMIT $1
   FOR UPDATE OF e SKIP LOCKED`;

// CTE + SELECT so the driver returns rows (a bare UPDATE returns a [rows, count] tuple).
const MARK_PUBLISHED_SQL = `
  WITH u AS (
    UPDATE platform.outbox_event
       SET publication_status = 'PUBLISHED', published_at = now(), updated_at = now(),
           attempt_count = attempt_count + 1
     WHERE id = $1 AND publication_status = 'PENDING'
    RETURNING id)
  SELECT count(*)::int AS n FROM u`;

const RECORD_FAILURE_SQL = `
  WITH u AS (
    UPDATE platform.outbox_event
       SET attempt_count = $2, updated_at = now(),
           publication_status = (CASE WHEN $3::boolean THEN 'FAILED' ELSE 'PENDING' END)::platform.outbox_publication_status
     WHERE id = $1 AND publication_status = 'PENDING'
    RETURNING id)
  SELECT count(*)::int AS n FROM u`;

/**
 * Four scalar subqueries, each served by a partial index (ix_outbox_event_pending / _failed), so
 * the health probe never aggregates the whole table. Ages are clamped at 0: `created_at` is written
 * by the app clock and can be ahead of the database's.
 */
const BACKLOG_SQL = `
  SELECT
    (SELECT count(*) FROM platform.outbox_event WHERE publication_status = 'PENDING')::int AS pending_count,
    (SELECT count(*) FROM platform.outbox_event WHERE publication_status = 'FAILED')::int AS failed_count,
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
        const claimed = await rows<ClaimedOutboxRow>(runner, CLAIM_SQL, [limit, backoff.baseMs, backoff.maxMs]);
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
      pendingCount: row?.pending_count ?? 0,
      failedCount: row?.failed_count ?? 0,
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
      this.logger.warn(`outbox relay rollback failed: ${errorText(error)}`);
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
      this.logger.warn(`outbox relay release failed: ${errorText(error)}`);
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
