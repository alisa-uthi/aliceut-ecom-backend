import type { DataSource, QueryRunner } from 'typeorm';

import { JobLock } from './job-lock';

interface FakeRunner {
  connect: jest.Mock<Promise<void>, []>;
  query: jest.Mock<Promise<unknown>, [string, unknown[]?]>;
  release: jest.Mock<Promise<void>, []>;
  releasePostgresConnection: jest.Mock<Promise<void>, [Error?]>;
}

function build(opts: { acquire?: boolean; unlockFails?: boolean; lockFails?: boolean } = {}): { lock: JobLock; runner: FakeRunner; errors: Array<Record<string, unknown>> } {
  const runner: FakeRunner = {
    connect: jest.fn(() => Promise.resolve()),
    query: jest.fn((sql: string): Promise<unknown> => {
      if (sql.includes('pg_try_advisory_lock') && opts.lockFails === true) return Promise.reject(new Error('reply lost'));
      if (sql.includes('pg_try_advisory_lock')) return Promise.resolve([{ locked: opts.acquire ?? true }]);
      if (sql.includes('pg_advisory_unlock') && opts.unlockFails === true) return Promise.reject(new Error('connection reset'));
      return Promise.resolve([{ unlocked: true }]);
    }),
    release: jest.fn(() => Promise.resolve()),
    releasePostgresConnection: jest.fn(() => Promise.resolve()),
  };
  const errors: Array<Record<string, unknown>> = [];
  const dataSource = { createQueryRunner: () => runner as unknown as QueryRunner } as unknown as DataSource;
  return { lock: new JobLock(dataSource, { error: (e) => errors.push(e) }), runner, errors };
}

describe('JobLock', () => {
  it('should run the work and return its result while holding the lock', async () => {
    const { lock, runner } = build();
    const work = jest.fn(() => Promise.resolve('done'));

    await expect(lock.run('job', work)).resolves.toEqual({ acquired: true, result: 'done' });
    expect(runner.query).toHaveBeenCalledWith(expect.stringContaining('pg_try_advisory_lock(hashtext($1))'), ['job']);
    expect(runner.query).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_unlock(hashtext($1))'), ['job']);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('should not run the work when the lock is held elsewhere', async () => {
    const { lock, runner } = build({ acquire: false });
    const work = jest.fn(() => Promise.resolve('x'));

    await expect(lock.run('job', work)).resolves.toEqual({ acquired: false });
    expect(work).not.toHaveBeenCalled();
    expect(runner.release).toHaveBeenCalledTimes(1);
    expect(runner.query).not.toHaveBeenCalledWith(expect.stringContaining('pg_advisory_unlock'), expect.anything());
  });

  it('should unlock and release when the work throws, and rethrow', async () => {
    const { lock, runner } = build();

    await expect(lock.run('job', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(runner.query).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_unlock'), ['job']);
    expect(runner.release).toHaveBeenCalledTimes(1);
  });

  it('should destroy the connection and log at error when the unlock fails', async () => {
    const { lock, runner, errors } = build({ unlockFails: true });

    await expect(lock.run('job', () => Promise.resolve(1))).resolves.toEqual({ acquired: true, result: 1 });
    expect(runner.releasePostgresConnection).toHaveBeenCalledTimes(1);
    expect(runner.release).not.toHaveBeenCalled();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: 'advisory unlock failed; connection destroyed', job: 'job' });
  });

  it('should keep the work error when both the work and the unlock fail', async () => {
    const { lock, runner } = build({ unlockFails: true });

    await expect(lock.run('job', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(runner.releasePostgresConnection).toHaveBeenCalledTimes(1);
  });

  it('should destroy the connection and rethrow when the lock query throws, since the server may hold the lock', async () => {
    const { lock, runner } = build({ lockFails: true });
    const work = jest.fn(() => Promise.resolve(1));

    await expect(lock.run('job', work)).rejects.toThrow('reply lost');

    expect(work).not.toHaveBeenCalled();
    expect(runner.releasePostgresConnection).toHaveBeenCalledTimes(1);
    expect(runner.release).not.toHaveBeenCalled();
  });
});
