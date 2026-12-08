import type { DataSource } from 'typeorm';

import { WorkerStateRegistry } from '@lib/platform';
import { JobRegistry } from '@lib/platform/scheduler';
import { JOB_LOCK_KEY_HASHES, OUTBOX_RELAY_LOCK_HASH } from '@lib/platform/testing';

import { assertDistinctJobLocks } from './assert-distinct-job-locks';
import { FX_REFRESH_JOB } from './fx-rate.scheduler';

const dataSourceReturning = (hash: (name: string) => number): DataSource =>
  ({ query: jest.fn((_sql: string, [name]: [string]) => Promise.resolve([{ hash: hash(name) }])) }) as unknown as DataSource;

describe('assertDistinctJobLocks', () => {
  it('should pass for one job', async () => {
    const registry = new JobRegistry(new WorkerStateRegistry());
    registry.register(FX_REFRESH_JOB);

    await expect(assertDistinctJobLocks(registry, dataSourceReturning(() => 1))).resolves.toBeUndefined();
  });

  it('should fail when two jobs share a hashtext', async () => {
    const registry = new JobRegistry(new WorkerStateRegistry());
    registry.register('a');
    registry.register('b');

    await expect(assertDistinctJobLocks(registry, dataSourceReturning(() => 7))).rejects.toThrow('share the advisory-lock hashtext');
  });
});

describe('the FX job advisory-lock key across processes', () => {
  const recorded = JOB_LOCK_KEY_HASHES[FX_REFRESH_JOB];

  it('should be a recorded key', () => {
    expect(recorded).toBeDefined();
  });

  it('should differ from the hashtext of every other job key (the search bootstrap) and of the outbox relay', () => {
    const others = Object.entries(JOB_LOCK_KEY_HASHES).filter(([name]) => name !== FX_REFRESH_JOB);

    for (const [name, hash] of others) {
      expect({ name, collides: hash === recorded }).toEqual({ name, collides: false });
    }
    expect(OUTBOX_RELAY_LOCK_HASH).not.toBe(recorded);
  });
});
