import { setTimeout as sleepFor } from 'node:timers/promises';

import { DataSource } from 'typeorm';

import type { BootstrapLock } from './products-index.bootstrap';

/** How long a waiter polls for the lock before giving up (the holder does a few Elasticsearch calls at most). */
export const BOOTSTRAP_LOCK_WAIT_BUDGET_MS = 120_000;
export const BOOTSTRAP_LOCK_POLL_MS = 250;

export interface PgAdvisoryLockOptions {
  waitBudgetMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export class BootstrapLockTimeoutError extends Error {
  constructor(key: string, waitedMs: number) {
    super(`Could not take the advisory lock "${key}" within ${waitedMs} ms: another process holds it`);
    this.name = 'BootstrapLockTimeoutError';
  }
}

/**
 * A session-level Postgres advisory lock on one dedicated connection, taken with `hashtext(key)` like every other
 * advisory-locked job. A waiter POLLS `pg_try_advisory_lock` with a short sleep instead of blocking in `pg_advisory_lock`:
 * a blocked statement counts against the connection's `statement_timeout` (30 s), which a holder doing several
 * Elasticsearch calls could outlast. The wait is bounded by a budget; then it fails and the process stops, like any
 * bootstrap failure. The lock is released in `finally`, and Postgres drops it anyway if the connection dies.
 */
export class PgAdvisoryLock implements BootstrapLock {
  constructor(
    private readonly dataSource: DataSource,
    private readonly options: PgAdvisoryLockOptions = {},
  ) {}

  async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const budget = this.options.waitBudgetMs ?? BOOTSTRAP_LOCK_WAIT_BUDGET_MS;
    const pollMs = this.options.pollMs ?? BOOTSTRAP_LOCK_POLL_MS;
    const sleep = this.options.sleep ?? ((ms: number) => sleepFor(ms));
    const now = this.options.now ?? Date.now;
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      const startedAt = now();
      for (;;) {
        const rows = (await runner.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [key])) as Array<{ locked: boolean }>;
        if (rows[0]?.locked === true) {
          break;
        }
        const waited = now() - startedAt;
        if (waited >= budget) {
          throw new BootstrapLockTimeoutError(key, waited);
        }
        await sleep(pollMs);
      }
      try {
        return await fn();
      } finally {
        await runner.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
      }
    } finally {
      await runner.release();
    }
  }
}
