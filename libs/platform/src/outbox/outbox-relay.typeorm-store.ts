import { Injectable, Logger } from '@nestjs/common';
import { DataSource, type QueryRunner } from 'typeorm';

import type {
  ClaimedOutboxRow,
  ClaimResult,
  IOutboxRelayStore,
  OutboxBacklog,
  OutboxClaim,
} from './outbox-relay.types';

/** Key of the relay's session-level advisory lock; `hashtext` as every other job (cleanup-jobs.md). */
export const OUTBOX_RELAY_LOCK_KEY = 'outbox-relay';

const CLAIM_SQL = `
  SELECT id, key, topic, event_type, event_version, payload, correlation_id, occurred_at,
         attempt_count, (EXTRACT(EPOCH FROM (now() - updated_at)) * 1000)::float8 AS idle_ms
    FROM platform.outbox_event
   WHERE publication_status = 'PENDING'
   ORDER BY created_at, id
   LIMIT $1
   FOR UPDATE SKIP LOCKED`;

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

const BACKLOG_SQL = `
  SELECT count(*) FILTER (WHERE publication_status = 'PENDING')::int AS pending_count,
         count(*) FILTER (WHERE publication_status = 'FAILED')::int AS failed_count,
         -- created_at is written by the app clock: clamp so skew never yields a negative age.
         GREATEST(COALESCE((EXTRACT(EPOCH FROM (now() - min(created_at) FILTER (WHERE publication_status = 'PENDING'))) * 1000)::float8, 0), 0) AS oldest_pending_age_ms
    FROM platform.outbox_event`;

/**
 * TypeORM adapter for the relay port. One dedicated connection per pass holds both the advisory
 * lock (session level) and the claim transaction, so the lock and the row locks share a lifetime:
 * if the process dies, Postgres drops the connection, rolls the claim back and releases the lock.
 */
@Injectable()
export class OutboxRelayTypeOrmStore implements IOutboxRelayStore {
  private readonly logger = new Logger(OutboxRelayTypeOrmStore.name);

  constructor(private readonly dataSource: DataSource) {}

  async claimBatch<T>(limit: number, fn: (claim: OutboxClaim) => Promise<T>): Promise<ClaimResult<T>> {
    const runner = this.dataSource.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      const lock = await rows<{ acquired: boolean }>(
        runner,
        'SELECT pg_try_advisory_lock(hashtext($1)) AS acquired',
        [OUTBOX_RELAY_LOCK_KEY],
      );
      locked = lock[0]?.acquired === true;
      if (!locked) {
        return { acquired: false };
      }
      await runner.startTransaction();
      try {
        const claimed = await rows<ClaimedOutboxRow>(runner, CLAIM_SQL, [limit]);
        const result = await fn(this.buildClaim(runner, claimed));
        await runner.commitTransaction();
        return { acquired: true, result };
      } catch (error) {
        await this.rollbackQuietly(runner);
        throw error;
      }
    } finally {
      await this.unlockAndRelease(runner, locked);
    }
  }

  async backlog(): Promise<OutboxBacklog> {
    const result = await this.dataSource.query<
      Array<{ pending_count: number; failed_count: number; oldest_pending_age_ms: number }>
    >(BACKLOG_SQL);
    const row = result[0];
    return {
      pendingCount: row?.pending_count ?? 0,
      failedCount: row?.failed_count ?? 0,
      oldestPendingAgeMs: Math.round(row?.oldest_pending_age_ms ?? 0),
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

  private async rollbackQuietly(runner: QueryRunner): Promise<void> {
    try {
      if (runner.isTransactionActive) {
        await runner.rollbackTransaction();
      }
    } catch (error) {
      // The connection is usually already gone (a killed relay); Postgres has rolled back for us.
      this.logger.warn(`outbox relay rollback failed: ${errorText(error)}`);
    }
  }

  /**
   * A session lock must never go back to the pool held: the next pass on that connection would
   * re-enter it and every other replica would read `lock_held` until the connection recycled
   * (cleanup-jobs.md, "The lock connection is never returned dirty").
   */
  private async unlockAndRelease(runner: QueryRunner, locked: boolean): Promise<void> {
    try {
      if (locked && !runner.isReleased) {
        await runner.query('SELECT pg_advisory_unlock_all()');
      }
    } catch (error) {
      this.logger.warn(`outbox relay unlock failed: ${errorText(error)}`);
    }
    try {
      await runner.release();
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
