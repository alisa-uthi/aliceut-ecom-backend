import { DataSource } from 'typeorm';

import type { BootstrapLock } from '@lib/search';

/**
 * A session-level Postgres advisory lock on one dedicated connection, taken with `hashtext(key)`
 * like every other workers job. Blocking: a second replica waits, then finds the work done.
 * The lock is released in `finally`, and Postgres drops it anyway if the connection dies.
 */
export class PgAdvisoryLock implements BootstrapLock {
  constructor(private readonly dataSource: DataSource) {}

  async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      await runner.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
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
