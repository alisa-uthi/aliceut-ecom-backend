import { HealthService } from './health.service';
import type { DependencyProbe, HealthOptions } from './health.types';

function counting(): { probe: DependencyProbe; calls: () => number; release: () => void } {
  let count = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const probe: DependencyProbe = {
    name: 'postgres',
    fatal: true,
    check: async () => {
      count += 1;
      await gate;
      return undefined;
    },
  };
  return { probe, calls: () => count, release };
}

const options = (cacheMs?: number): HealthOptions => ({ probeTimeoutMs: 1000, totalTimeoutMs: 2000, cacheMs });

describe('HealthService single-flight and cache (C5a)', () => {
  it('should run the probes once for concurrent callers', async () => {
    const { probe, calls, release } = counting();
    const service = new HealthService([probe], options(0));

    const pending = [service.checkAll(), service.checkAll(), service.checkAll()];
    release();
    const reports = await Promise.all(pending);

    expect(calls()).toBe(1);
    expect(reports[0]).toBe(reports[1]);
    expect(reports[1]).toBe(reports[2]);
  });

  it('should reuse a finished report inside the cache window and probe again after it', async () => {
    let now = 10_000;
    const probe: DependencyProbe = { name: 'postgres', fatal: true, check: jest.fn().mockResolvedValue(undefined) };
    const service = new HealthService([probe], options(2000));
    service.now = () => now;

    await service.checkAll();
    now += 1999;
    await service.checkAll();
    expect(probe.check).toHaveBeenCalledTimes(1);

    now += 2;
    await service.checkAll();
    expect(probe.check).toHaveBeenCalledTimes(2);
  });

  it('should default to a 2 s cache when the option is absent', async () => {
    const probe: DependencyProbe = { name: 'postgres', fatal: true, check: jest.fn().mockResolvedValue(undefined) };
    const service = new HealthService([probe], options(undefined));

    await service.checkAll();
    await service.checkAll();

    expect(probe.check).toHaveBeenCalledTimes(1);
  });

  it('should disable the cache with HEALTH_CACHE_MS=0', async () => {
    const probe: DependencyProbe = { name: 'postgres', fatal: true, check: jest.fn().mockResolvedValue(undefined) };
    const service = new HealthService([probe], options(0));

    await service.checkAll();
    await service.checkAll();

    expect(probe.check).toHaveBeenCalledTimes(2);
  });

  it('should let the next caller start a fresh run once the in-flight one settled', async () => {
    const probe: DependencyProbe = { name: 'postgres', fatal: true, check: jest.fn().mockResolvedValue(undefined) };
    const service = new HealthService([probe], options(0));

    await Promise.all([service.checkAll(), service.checkAll()]);
    await service.checkAll();

    expect(probe.check).toHaveBeenCalledTimes(2);
  });

  it('should cache a down report too, so a dead dependency is not probed on every call', async () => {
    const probe: DependencyProbe = { name: 'postgres', fatal: true, check: jest.fn().mockRejectedValue(new Error('boom')) };
    const service = new HealthService([probe], options(2000));

    const first = await service.checkAll();
    const second = await service.checkAll();

    expect(first.status).toBe('down');
    expect(second).toBe(first);
    expect(probe.check).toHaveBeenCalledTimes(1);
  });
});
