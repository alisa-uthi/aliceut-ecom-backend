
import { GroupConsumersService, jitteredDelayMs } from './group-consumers.service';
import type { StartableConsumer } from './kafka-group-consumer';
import { WorkerStateRegistry } from '../health/worker-state.registry';

class FakeConsumer implements StartableConsumer {
  starts = 0;
  stops = 0;
  constructor(
    readonly group: string,
    private failuresLeft = 0,
  ) {}
  assignedPartitions(): number {
    return 1;
  }
  lastEventAt(): Date | undefined {
    return undefined;
  }
  start(): Promise<void> {
    if (this.failuresLeft > 0) {
      this.failuresLeft -= 1;
      return Promise.reject(new Error('broker down'));
    }
    this.starts += 1;
    return Promise.resolve();
  }
  stop(): Promise<void> {
    this.stops += 1;
    return Promise.resolve();
  }
}

describe('jitteredDelayMs', () => {
  it('should spread the delay by +/- the fraction and be deterministic for a given random', () => {
    expect(jitteredDelayMs(1000, 0.2, () => 0)).toBe(800);
    expect(jitteredDelayMs(1000, 0.2, () => 0.5)).toBe(1000);
    expect(jitteredDelayMs(1000, 0.2, () => 0.999999)).toBe(1200);
  });

  it('should leave the delay alone with a jitter of 0 and never go below 1 ms', () => {
    expect(jitteredDelayMs(1000, 0, () => 0.9)).toBe(1000);
    expect(jitteredDelayMs(1, 0.2, () => 0)).toBe(1);
  });
});

describe('GroupConsumersService', () => {
  it('should register every group with the health registry and start them', async () => {
    const registry = new WorkerStateRegistry();
    const consumers = [new FakeConsumer('search.a'), new FakeConsumer('search.b')];
    const service = new GroupConsumersService(consumers, registry, { restartDelayMs: 1 });

    service.onApplicationBootstrap();
    await service.ready();

    expect(registry.consumerGroups.map((g) => g.group)).toEqual(['search.a', 'search.b']);
    expect(consumers.map((c) => c.starts)).toEqual([1, 1]);
  });

  it('should keep retrying a consumer whose broker is down until it starts, without failing boot', async () => {
    const flaky = new FakeConsumer('search.flaky', 2);
    const service = new GroupConsumersService([flaky], new WorkerStateRegistry(), { restartDelayMs: 1, restartJitter: 0 });

    service.onApplicationBootstrap();
    await service.ready();

    expect(flaky.starts).toBe(1);
  });

  it('should stop every consumer and run the stop hook on shutdown, even if one stop fails', async () => {
    const a = new FakeConsumer('search.a');
    const b = new FakeConsumer('search.b');
    jest.spyOn(a, 'stop').mockRejectedValueOnce(new Error('disconnect failed'));
    const onStop = jest.fn(() => Promise.resolve());
    const service = new GroupConsumersService([a, b], new WorkerStateRegistry(), { restartDelayMs: 1, onStop });

    service.onApplicationBootstrap();
    await service.ready();
    await service.onApplicationShutdown();

    expect(b.stops).toBe(1);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('should wait for an in-flight start to finish before running the stop hook', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const consumer = new FakeConsumer('search.slow');
    jest.spyOn(consumer, 'start').mockImplementation(() => gate);
    const onStop = jest.fn(() => Promise.resolve());
    const service = new GroupConsumersService([consumer], new WorkerStateRegistry(), { restartDelayMs: 1, onStop });

    service.onApplicationBootstrap();
    const shutdown = service.onApplicationShutdown();
    await new Promise((resolve) => setImmediate(resolve));
    expect(consumer.stops).toBe(1);
    expect(onStop).not.toHaveBeenCalled();

    release();
    await shutdown;

    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('should not restart a consumer after shutdown has begun', async () => {
    const stuck = new FakeConsumer('search.stuck', 1_000);
    const service = new GroupConsumersService([stuck], new WorkerStateRegistry(), { restartDelayMs: 1 });

    service.onApplicationBootstrap();
    await service.onApplicationShutdown();
    await service.ready();

    expect(stuck.starts).toBe(0);
  });

  it('should finish shutdown quickly when a consumer is stuck in its restart sleep', async () => {
    const stuck = new FakeConsumer('search.stuck', 1_000);
    // A delay far longer than the bound below, so only an aborted sleep can pass. Without the abort this test also
    // fails on jest's own 5 s timeout; the explicit bound is generous so a loaded CI runner cannot trip it.
    const service = new GroupConsumersService([stuck], new WorkerStateRegistry(), { restartDelayMs: 120_000 });

    service.onApplicationBootstrap();
    await new Promise((resolve) => setImmediate(resolve));
    const began = Date.now();
    await service.onApplicationShutdown();

    expect(Date.now() - began).toBeLessThan(4000);
  });
});
