import { ConfigService } from '@nestjs/config';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { Test, type TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';

import { WorkerStateRegistry } from '@lib/platform';
import { PricingApplicationService } from '@lib/pricing';

import { FX_REFRESH_JOB, FX_SCHEDULER_LOGGER, FxRateScheduler } from './fx-rate.scheduler';
import { JobLock } from './job-lock';
import { JobRegistry } from './job-registry';

/**
 * Real Nest DI with the REAL FxRateScheduler, JobLock, JobRegistry and the library's SchedulerRegistry; only the
 * edges are fake (config, DataSource, PricingApplicationService, the worker state registry). Fake timers: no
 * network and no real timer.
 */
async function compile(cron: string): Promise<{ moduleRef: TestingModule; refresh: jest.Mock }> {
  const refresh = jest.fn(() => Promise.resolve({ outcome: 'UNCHANGED', pairs: 0, staleHours: 0 }));
  const runner = {
    connect: jest.fn(() => Promise.resolve()),
    query: jest.fn((sql: string) => Promise.resolve(sql.includes('pg_try_advisory_lock') ? [{ locked: true }] : [])),
    release: jest.fn(() => Promise.resolve()),
  };
  const moduleRef = await Test.createTestingModule({
    imports: [ScheduleModule.forRoot()],
    providers: [
      FxRateScheduler,
      JobLock,
      JobRegistry,
      { provide: WorkerStateRegistry, useValue: { registerScheduler: jest.fn() } },
      { provide: DataSource, useValue: { createQueryRunner: () => runner } },
      {
        provide: ConfigService,
        useValue: { getOrThrow: () => cron, get: (_key: string, fallback: unknown) => fallback },
      },
      // The boot-time check sees fresh rates, so the only thing that could call refresh is a cron tick.
      { provide: PricingApplicationService, useValue: { refreshRates: refresh, getOldestFxAsOf: () => Promise.resolve(new Date()) } },
      { provide: FX_SCHEDULER_LOGGER, useValue: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } },
    ],
  }).compile();
  return { moduleRef, refresh };
}

describe('FxRateScheduler booted through Nest DI', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('should fail onModuleInit with a message naming FX_RATE_REFRESH_CRON for an invalid expression', async () => {
    const { moduleRef } = await compile('not a cron');

    await expect(moduleRef.init()).rejects.toThrow(/FX_RATE_REFRESH_CRON/);
    await moduleRef.close().catch(() => undefined);
  });

  it('should register the job on init, start it at bootstrap and stop it on destroy', async () => {
    const { moduleRef, refresh } = await compile('0 * * * *');
    jest.setSystemTime(new Date('2026-12-07T10:30:00.000Z'));

    await moduleRef.init();
    const registry = moduleRef.get(SchedulerRegistry);
    const job = registry.getCronJob(FX_REFRESH_JOB);
    expect(moduleRef.get(JobRegistry).registeredJobs()).toBe(1);

    // init() runs onModuleInit and onApplicationBootstrap of every provider: the job is now running.
    expect(job.isActive).toBe(true);
    await jest.advanceTimersByTimeAsync(31 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(1);

    await moduleRef.close();
    expect(job.isActive).toBe(false);
    await jest.advanceTimersByTimeAsync(2 * 3_600_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('should not fire before the next scheduled hour', async () => {
    const { moduleRef, refresh } = await compile('0 * * * *');
    jest.setSystemTime(new Date('2026-12-07T10:30:00.000Z'));
    await moduleRef.init();

    await jest.advanceTimersByTimeAsync(29 * 60_000);

    expect(refresh).not.toHaveBeenCalled();
    await moduleRef.close();
  });
});
