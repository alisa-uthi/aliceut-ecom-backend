import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource, type QueryRunner } from 'typeorm';

export type JobLockResult<T> = { acquired: false } | { acquired: true; result: T };

export interface JobLockLogger {
  error(entry: Record<string, unknown>): void;
}
export const JOB_LOCK_LOGGER = Symbol('JobLockLogger');

interface PostgresRunner {
  releasePostgresConnection?: (error?: Error) => Promise<void>;
}

/**
 * Cross-replica single-flight for a scheduled job (cleanup-jobs.md): a session-level
 * `pg_try_advisory_lock(hashtext(name))` on a DEDICATED connection, released in `finally`. If the unlock
 * query fails the session may still hold the lock, so the connection is destroyed (released with an
 * error, which makes the pool discard it, the same rule as the outbox relay) and an error is logged.
 */
@Injectable()
export class JobLock {
  private readonly logger: JobLockLogger;

  constructor(
    private readonly dataSource: DataSource,
    @Optional() @Inject(JOB_LOCK_LOGGER) logger?: JobLockLogger,
  ) {
    this.logger = logger ?? new Logger(JobLock.name);
  }

  async run<T>(name: string, work: () => Promise<T>): Promise<JobLockResult<T>> {
    const runner = this.dataSource.createQueryRunner();
    let poisoned: Error | undefined;
    try {
      await runner.connect();
      let rows: Array<{ locked: boolean }>;
      try {
        rows = (await runner.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [name])) as Array<{ locked: boolean }>;
      } catch (error) {
        // The server may have taken the lock and the reply been lost: the session must not go back to the pool.
        poisoned = error instanceof Error ? error : new Error(String(error));
        throw error;
      }
      if (rows[0]?.locked !== true) return { acquired: false };
      try {
        return { acquired: true, result: await work() };
      } finally {
        poisoned = await this.unlock(runner, name);
      }
    } finally {
      await this.release(runner, poisoned);
    }
  }

  private async unlock(runner: QueryRunner, name: string): Promise<Error | undefined> {
    try {
      await runner.query('SELECT pg_advisory_unlock(hashtext($1))', [name]);
      return undefined;
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.logger.error({ message: 'advisory unlock failed; connection destroyed', job: name, context: { error: failure.message } });
      return failure;
    }
  }

  private async release(runner: QueryRunner, poisoned: Error | undefined): Promise<void> {
    const destroy = (runner as unknown as PostgresRunner).releasePostgresConnection;
    if (poisoned !== undefined && typeof destroy === 'function') {
      await destroy.call(runner, poisoned);
    } else {
      await runner.release();
    }
  }
}
