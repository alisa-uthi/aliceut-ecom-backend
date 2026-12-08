import { DataSource } from 'typeorm';

import { JobLock } from './job-lock';
import { startTestDatabase, type TestDatabase } from '../../../../tools/test-db';

jest.setTimeout(180_000);

describe('JobLock against real Postgres', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let lock: JobLock;

  beforeAll(async () => {
    db = await startTestDatabase({ migrate: false });
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [], poolSize: 6 }).initialize();
    lock = new JobLock(dataSource, { error: () => undefined });
  });

  afterAll(async () => {
    await dataSource.destroy();
    await db.stop();
  });

  const gate = (): { promise: Promise<void>; open: () => void } => {
    let open: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  };

  it('should refuse a second concurrent run of the same name, then allow a third after the first finishes', async () => {
    const hold = gate();
    const entered = gate();
    const first = lock.run('job-a', async () => {
      entered.open();
      await hold.promise;
      return 'first';
    });
    await entered.promise;

    const second = await lock.run('job-a', () => Promise.resolve('second'));
    hold.open();
    const firstResult = await first;
    const third = await lock.run('job-a', () => Promise.resolve('third'));

    expect(second).toEqual({ acquired: false });
    expect(firstResult).toEqual({ acquired: true, result: 'first' });
    expect(third).toEqual({ acquired: true, result: 'third' });
  });

  it('should not block a different name', async () => {
    const hold = gate();
    const entered = gate();
    const first = lock.run('job-b', async () => {
      entered.open();
      await hold.promise;
    });
    await entered.promise;

    const other = await lock.run('job-c', () => Promise.resolve('ok'));
    hold.open();
    await first;

    expect(other).toEqual({ acquired: true, result: 'ok' });
  });

  it('should release the lock when the work throws', async () => {
    await expect(lock.run('job-d', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');

    await expect(lock.run('job-d', () => Promise.resolve('after'))).resolves.toEqual({ acquired: true, result: 'after' });
  });
});
