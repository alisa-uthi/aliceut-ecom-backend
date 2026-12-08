import type { ConfigService } from '@nestjs/config';
import type { SchedulerRegistry } from '@nestjs/schedule';

import type { PricingApplicationService, RefreshFxRatesResult } from '@lib/pricing';

import { FxRateScheduler, FX_REFRESH_JOB } from './fx-rate.scheduler';
import type { JobLock, JobLockResult } from './job-lock';
import { JobRegistry } from './job-registry';

type Entry = Record<string, unknown>;

function build(opts: { cron?: string; onStart?: boolean; oldest?: Date | null | Error; lock?: (work: () => Promise<unknown>) => Promise<JobLockResult<unknown>>; refresh?: () => Promise<RefreshFxRatesResult> } = {}) {
  const logs: Array<{ level: string; entry: Entry }> = [];
  const added: Array<{ name: string; job: { cronTime: { source: unknown }; stop(): void; isActive: boolean } }> = [];
  const registry = new JobRegistry({ registerScheduler: () => undefined } as never);
  const refresh = jest.fn(opts.refresh ?? ((): Promise<RefreshFxRatesResult> => Promise.resolve({ outcome: 'UPDATED', pairs: 12, staleHours: 3 })));
  const run = jest.fn((_name: string, work: () => Promise<unknown>) => (opts.lock ?? (async (w) => ({ acquired: true as const, result: await w() })))(work));
  const scheduler = new FxRateScheduler(
    {
      getOrThrow: () => opts.cron ?? '0 * * * *',
      get: (key: string, fallback?: unknown) => (key === 'FX_RATE_REFRESH_ON_START' ? (opts.onStart ?? fallback) : undefined),
    } as unknown as ConfigService,
    { addCronJob: (name: string, job: never) => added.push({ name, job }) } as unknown as SchedulerRegistry,
    registry,
    { run } as unknown as JobLock,
    {
      refreshRates: refresh,
      getOldestFxAsOf: jest.fn((): Promise<Date | null> => {
        const o = opts.oldest === undefined ? new Date() : opts.oldest;
        return o instanceof Error ? Promise.reject(o) : Promise.resolve(o);
      }),
    } as unknown as PricingApplicationService,
    {
      log: (entry) => logs.push({ level: 'log', entry }),
      warn: (entry) => logs.push({ level: 'warn', entry }),
      error: (entry) => logs.push({ level: 'error', entry }),
    },
  );
  return { scheduler, registry, refresh, run, logs, added };
}

describe('FxRateScheduler', () => {
  it('should register the job, add a UTC cron job built from the configured expression, and not start it before bootstrap', async () => {
    const { scheduler, registry, added } = build({ cron: '*/5 * * * *' });

    scheduler.onModuleInit();

    expect(registry.registeredJobs()).toBe(1);
    expect(added.map((a) => a.name)).toEqual([FX_REFRESH_JOB]);
    expect(added[0]?.job.cronTime.source).toBe('*/5 * * * *');
    await scheduler.onModuleDestroy();
  });

  it('should fail start-up with a message naming FX_RATE_REFRESH_CRON for an invalid expression', () => {
    const { scheduler } = build({ cron: 'not a cron' });

    expect(() => scheduler.onModuleInit()).toThrow(/FX_RATE_REFRESH_CRON/);
  });

  it('should record the tick, take the lock under the job name and log the outcome with job, correlationId, pairs and durationMs', async () => {
    const { scheduler, registry, run, refresh, logs } = build();
    scheduler.onModuleInit();

    await scheduler.tick();

    expect(registry.lastTickAt()).toBeInstanceOf(Date);
    expect(run).toHaveBeenCalledWith('refresh-fx-rates', expect.any(Function));
    expect(refresh).toHaveBeenCalledTimes(1);
    const line = logs.find((l) => l.level === 'log');
    expect(line?.entry).toMatchObject({ job: 'refresh-fx-rates', outcome: 'UPDATED', pairs: 12 });
    expect(line?.entry['correlationId']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(typeof line?.entry['durationMs']).toBe('number');
    await scheduler.onModuleDestroy();
  });

  it('should skip with a warn and skipped lock_held when the lock is held', async () => {
    const { scheduler, refresh, logs } = build({ lock: () => Promise.resolve({ acquired: false }) });
    scheduler.onModuleInit();

    await scheduler.tick();

    expect(refresh).not.toHaveBeenCalled();
    expect(logs.find((l) => l.level === 'warn')?.entry).toMatchObject({ job: 'refresh-fx-rates', skipped: 'lock_held' });
    await scheduler.onModuleDestroy();
  });

  it('should log an error with message and stack and swallow it when the run throws', async () => {
    const { scheduler, logs } = build({ refresh: () => Promise.reject(new Error('db down')) });
    scheduler.onModuleInit();

    await expect(scheduler.tick()).resolves.toBeUndefined();

    const line = logs.find((l) => l.level === 'error');
    expect(line?.entry).toMatchObject({ job: 'refresh-fx-rates' });
    expect(JSON.stringify(line?.entry)).toContain('db down');
    expect((line?.entry['context'] as { stack?: string }).stack).toContain('Error: db down');
    await scheduler.onModuleDestroy();
  });

  it('should log a provider failure once at warn with only the outcome and job, since the handler already logged the reason at error', async () => {
    const { scheduler, logs } = build({ refresh: () => Promise.resolve({ outcome: 'PROVIDER_FAILED', pairs: 0, staleHours: 2 }) });
    scheduler.onModuleInit();

    await scheduler.tick();

    expect(logs.filter((l) => l.level === 'error')).toHaveLength(0);
    const warn = logs.find((l) => l.level === 'warn');
    expect(warn?.entry).toMatchObject({ job: 'refresh-fx-rates', outcome: 'PROVIDER_FAILED' });
    await scheduler.onModuleDestroy();
  });

  it('should log a lock error too, and still record the tick', async () => {
    const { scheduler, registry, logs } = build({ lock: () => Promise.reject(new Error('pool exhausted')) });
    scheduler.onModuleInit();

    await scheduler.tick();

    expect(registry.lastTickAt()).toBeDefined();
    expect(logs.some((l) => l.level === 'error')).toBe(true);
    await scheduler.onModuleDestroy();
  });

  it('should skip a tick that starts while the previous run is still going', async () => {
    let finish: () => void = () => undefined;
    const pending = new Promise<RefreshFxRatesResult>((resolve) => {
      finish = () => resolve({ outcome: 'UNCHANGED', pairs: 0, staleHours: 1 });
    });
    const { scheduler, refresh, logs } = build({ refresh: () => pending });
    scheduler.onModuleInit();

    const first = scheduler.tick();
    await scheduler.tick();
    finish();
    await first;

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(logs.find((l) => l.level === 'warn')?.entry).toMatchObject({ skipped: 'still_running' });
    await scheduler.tick();
    expect(refresh).toHaveBeenCalledTimes(1 + 1);
    await scheduler.onModuleDestroy();
  });

  it('should run the work inside a correlation context so outbox rows carry the id', async () => {
    const { getCorrelationId } = await import('@lib/shared');
    let seen: string | undefined;
    const { scheduler, logs } = build({
      refresh: () => {
        seen = getCorrelationId();
        return Promise.resolve({ outcome: 'UNCHANGED', pairs: 0, staleHours: 0 });
      },
    });
    scheduler.onModuleInit();

    await scheduler.tick();

    expect(seen).toBe(logs.find((l) => l.level === 'log')?.entry['correlationId']);
    await scheduler.onModuleDestroy();
  });

  describe('boot-time run', () => {
    const flush = async (): Promise<void> => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };
    const hoursAgo = (h: number): Date => new Date(Date.now() - h * 3_600_000);

    it.each([
      ['the table is empty', null],
      ['the oldest as_of is older than one hour', hoursAgo(2)],
    ])('should run one refresh at bootstrap when %s', async (_n, oldest) => {
      const { scheduler, refresh } = build({ oldest });
      scheduler.onModuleInit();

      scheduler.onApplicationBootstrap();
      await flush();

      expect(refresh).toHaveBeenCalledTimes(1);
      await scheduler.onModuleDestroy();
    });

    it('should not run when the rates are fresh', async () => {
      const { scheduler, refresh } = build({ oldest: hoursAgo(0.5) });
      scheduler.onModuleInit();

      scheduler.onApplicationBootstrap();
      await flush();

      expect(refresh).not.toHaveBeenCalled();
      await scheduler.onModuleDestroy();
    });

    it('should not run when FX_RATE_REFRESH_ON_START is false', async () => {
      const { scheduler, refresh } = build({ oldest: null, onStart: false });
      scheduler.onModuleInit();

      scheduler.onApplicationBootstrap();
      await flush();

      expect(refresh).not.toHaveBeenCalled();
      await scheduler.onModuleDestroy();
    });

    it('should not block bootstrap and should swallow and log a failure of the boot check', async () => {
      const { scheduler, refresh, logs } = build({ oldest: new Error('db down') });
      scheduler.onModuleInit();

      expect(scheduler.onApplicationBootstrap()).toBeUndefined();
      await flush();

      expect(refresh).not.toHaveBeenCalled();
      expect(logs.find((l) => l.level === 'error')?.entry).toMatchObject({ job: 'refresh-fx-rates', message: 'FX boot check failed' });
      await scheduler.onModuleDestroy();
    });

    it('should go through the lock and swallow a failing refresh at boot', async () => {
      const { scheduler, run, logs } = build({ oldest: null, refresh: () => Promise.reject(new Error('provider bug')) });
      scheduler.onModuleInit();

      scheduler.onApplicationBootstrap();
      await flush();

      expect(run).toHaveBeenCalledTimes(1);
      expect(logs.some((l) => l.level === 'error' && l.entry['message'] === 'FX refresh failed')).toBe(true);
      await scheduler.onModuleDestroy();
    });
  });

  describe('shutdown', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('should stop the cron job and wait for the tick in flight', async () => {
      let finish: () => void = () => undefined;
      const pending = new Promise<RefreshFxRatesResult>((resolve) => {
        finish = () => resolve({ outcome: 'UPDATED', pairs: 12, staleHours: 0 });
      });
      const { scheduler, added, logs } = build({ refresh: () => pending });
      scheduler.onModuleInit();
      scheduler.onApplicationBootstrap();
      const stop = jest.spyOn(added[0]!.job, 'stop');
      void scheduler.tick();

      let destroyed = false;
      const destroying = scheduler.onModuleDestroy().then(() => {
        destroyed = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(stop).toHaveBeenCalled();
      expect(destroyed).toBe(false);

      finish();
      await destroying;
      expect(destroyed).toBe(true);
      expect(logs.some((l) => l.level === 'warn' && l.entry['message'] === 'FX refresh still running at shutdown')).toBe(false);
    });

    it('should give up after ten seconds and warn when the tick does not finish', async () => {
      jest.useFakeTimers();
      const never = new Promise<RefreshFxRatesResult>(() => undefined);
      const { scheduler, logs } = build({ refresh: () => never });
      scheduler.onModuleInit();
      void scheduler.tick();

      const destroying = scheduler.onModuleDestroy();
      await jest.advanceTimersByTimeAsync(9_999);
      expect(logs.some((l) => l.level === 'warn' && l.entry['message'] === 'FX refresh still running at shutdown')).toBe(false);
      await jest.advanceTimersByTimeAsync(2);
      await destroying;

      expect(logs.find((l) => l.entry['message'] === 'FX refresh still running at shutdown')?.level).toBe('warn');
    });
  });
});
