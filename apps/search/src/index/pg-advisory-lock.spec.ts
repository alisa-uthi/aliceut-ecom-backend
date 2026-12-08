import type { DataSource } from 'typeorm';

import { BootstrapLockTimeoutError, PgAdvisoryLock } from './pg-advisory-lock';

function fakeSource(answers: boolean[]): { source: DataSource; queries: string[]; released: () => boolean } {
  const queries: string[] = [];
  let released = false;
  const runner = {
    connect: () => Promise.resolve(),
    release: () => {
      released = true;
      return Promise.resolve();
    },
    query: (sql: string) => {
      queries.push(sql.split('(')[0] ?? sql);
      return Promise.resolve(sql.includes('pg_try_advisory_lock') ? [{ locked: answers.shift() ?? false }] : []);
    },
  };
  return { source: { createQueryRunner: () => runner } as unknown as DataSource, queries, released: () => released };
}

describe('PgAdvisoryLock (poll)', () => {
  it('should poll with the sleep between attempts, run fn once it holds the lock, then unlock and release', async () => {
    const { source, queries, released } = fakeSource([false, false, true]);
    const sleeps: number[] = [];
    const lock = new PgAdvisoryLock(source, { pollMs: 50, sleep: (ms) => Promise.resolve(void sleeps.push(ms)) });

    await expect(lock.withLock('k', () => Promise.resolve('done'))).resolves.toBe('done');

    expect(sleeps).toEqual([50, 50]);
    expect(queries).toEqual(['SELECT pg_try_advisory_lock', 'SELECT pg_try_advisory_lock', 'SELECT pg_try_advisory_lock', 'SELECT pg_advisory_unlock']);
    expect(released()).toBe(true);
  });

  it('should fail with BootstrapLockTimeoutError once the wait budget is spent, never running fn or unlocking a lock it never held', async () => {
    const { source, queries, released } = fakeSource([]);
    let clock = 0;
    const fn = jest.fn();
    const lock = new PgAdvisoryLock(source, {
      waitBudgetMs: 1000,
      pollMs: 400,
      now: () => clock,
      sleep: (ms) => Promise.resolve(void (clock += ms)),
    });

    await expect(lock.withLock('k', fn)).rejects.toThrow(BootstrapLockTimeoutError);

    expect(fn).not.toHaveBeenCalled();
    expect(queries.every((q) => q === 'SELECT pg_try_advisory_lock')).toBe(true);
    expect(released()).toBe(true);
  });

  it('should unlock and release when fn throws', async () => {
    const { source, queries, released } = fakeSource([true]);

    await expect(new PgAdvisoryLock(source).withLock('k', () => Promise.reject(new Error('drift')))).rejects.toThrow('drift');

    expect(queries).toEqual(['SELECT pg_try_advisory_lock', 'SELECT pg_advisory_unlock']);
    expect(released()).toBe(true);
  });
});
