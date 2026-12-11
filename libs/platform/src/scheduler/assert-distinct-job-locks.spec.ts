import type { DataSource } from 'typeorm';

import { assertDistinctJobLocks } from './assert-distinct-job-locks';
import { JobRegistry } from './job-registry';
import { WorkerStateRegistry } from '../health/worker-state.registry';

const dataSourceReturning = (hash: (name: string) => number): DataSource =>
  ({ query: jest.fn((_sql: string, [name]: [string]) => Promise.resolve([{ hash: hash(name) }])) }) as unknown as DataSource;

describe('assertDistinctJobLocks', () => {
  it('should pass for one job', async () => {
    const registry = new JobRegistry(new WorkerStateRegistry());
    registry.register('a');

    await expect(assertDistinctJobLocks(registry, dataSourceReturning(() => 1))).resolves.toBeUndefined();
  });

  it('should fail when two jobs share a hashtext', async () => {
    const registry = new JobRegistry(new WorkerStateRegistry());
    registry.register('a');
    registry.register('b');

    await expect(assertDistinctJobLocks(registry, dataSourceReturning(() => 7))).rejects.toThrow('share the advisory-lock hashtext');
  });
});
