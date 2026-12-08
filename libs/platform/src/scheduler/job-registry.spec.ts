import { JobRegistry } from './job-registry';
import { WorkerStateRegistry } from '../health/worker-state.registry';


describe('JobRegistry', () => {
  it('should register itself as the scheduler state source', () => {
    const state = new WorkerStateRegistry();
    const registry = new JobRegistry(state);

    expect(state.scheduler).toBe(registry);
  });

  it('should count registered jobs and report no tick before the first', () => {
    const registry = new JobRegistry(new WorkerStateRegistry());
    registry.register('a');
    registry.register('b');

    expect(registry.registeredJobs()).toBe(2);
    expect(registry.lastTickAt()).toBeUndefined();
  });

  it('should report the most recent tick across jobs', () => {
    let now = new Date('2026-12-07T10:00:00Z');
    const registry = new JobRegistry(new WorkerStateRegistry(), () => now);
    registry.register('a');
    registry.register('b');

    registry.recordTick('a');
    now = new Date('2026-12-07T10:05:00Z');
    registry.recordTick('b');
    now = new Date('2026-12-07T10:07:00Z');
    registry.recordTick('a');

    expect(registry.lastTickAt()).toEqual(new Date('2026-12-07T10:07:00Z'));
  });

  it('should refuse a tick for a job that was never registered', () => {
    const registry = new JobRegistry(new WorkerStateRegistry());

    expect(() => registry.recordTick('ghost')).toThrow('ghost');
  });

  it('should pass the assertion when names and hashes are distinct', async () => {
    const registry = new JobRegistry(new WorkerStateRegistry());
    registry.register('a');
    registry.register('b');

    await expect(registry.assertDistinctLockKeys((name) => Promise.resolve(name === 'a' ? 1 : 2))).resolves.toBeUndefined();
  });

  it('should throw naming a duplicated job name', async () => {
    const registry = new JobRegistry(new WorkerStateRegistry());
    registry.register('same');
    registry.register('same');

    await expect(registry.assertDistinctLockKeys(() => Promise.resolve(1))).rejects.toThrow(/duplicate.*same/i);
  });

  it('should throw naming two jobs whose hashes collide', async () => {
    const registry = new JobRegistry(new WorkerStateRegistry());
    registry.register('alpha');
    registry.register('beta');

    await expect(registry.assertDistinctLockKeys(() => Promise.resolve(7))).rejects.toThrow(/alpha.*beta|beta.*alpha/);
  });
});
