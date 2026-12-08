import { Inject, Injectable, Logger, Optional, type OnApplicationBootstrap, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob, validateCronExpression } from 'cron';

import { PricingApplicationService } from '@lib/pricing';
import { runWithCorrelation, uuidv7 } from '@lib/shared';

import { JobLock } from './job-lock';
import { JobRegistry } from './job-registry';

export const FX_REFRESH_JOB = 'refresh-fx-rates';
const SHUTDOWN_WAIT_MS = 10_000;
const BOOT_REFRESH_AFTER_MS = 3_600_000;

export const FX_SCHEDULER_LOGGER = Symbol('FxSchedulerLogger');

export interface FxSchedulerLogger {
  log(entry: Record<string, unknown>): void;
  warn(entry: Record<string, unknown>): void;
  error(entry: Record<string, unknown>): void;
}

/**
 * The cron method of the FX refresh (US-P-19): takes the advisory lock and calls
 * `PricingApplicationService.refreshRates()`. The schedule is `FX_RATE_REFRESH_CRON` (UTC), read through
 * ConfigService with the schema's default, so the job is registered on the library's `SchedulerRegistry`
 * from `onModuleInit` instead of with `@Cron(...)`: a decorator argument is fixed when the class is loaded,
 * before ConfigModule has validated and defaulted the environment. The library still owns the timer and
 * stops it on shutdown.
 *
 * Nothing escapes the tick: a thrown error is logged with its stack and swallowed so the next tick fires.
 */
@Injectable()
export class FxRateScheduler implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger: FxSchedulerLogger;
  private running = false;
  private job: CronJob | undefined;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly config: ConfigService,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly jobs: JobRegistry,
    private readonly lock: JobLock,
    private readonly pricing: PricingApplicationService,
    @Optional() @Inject(FX_SCHEDULER_LOGGER) logger?: FxSchedulerLogger,
  ) {
    this.logger = logger ?? new Logger(FxRateScheduler.name);
  }

  onModuleInit(): void {
    const expression = this.config.getOrThrow<string>('FX_RATE_REFRESH_CRON');
    const validation = validateCronExpression(expression);
    if (!validation.valid) {
      throw new Error(`FX_RATE_REFRESH_CRON is not a valid cron expression: ${String(validation.error)}`);
    }
    this.jobs.register(FX_REFRESH_JOB);
    this.job = CronJob.from({ cronTime: expression, onTick: () => {
        void this.tick();
      }, start: false, timeZone: 'UTC' });
    this.schedulerRegistry.addCronJob(FX_REFRESH_JOB, this.job);
  }

  /** Started once every module is initialised, so no tick can fire into a half-built process. */
  onApplicationBootstrap(): void {
    this.job?.start();
    // Fired, not awaited: a slow provider or database must not hold start-up, and nothing may escape.
    void this.bootRun();
  }

  async onModuleDestroy(): Promise<void> {
    await this.job?.stop();
    if (this.inFlight.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), SHUTDOWN_WAIT_MS);
    });
    try {
      const result = await Promise.race([Promise.all([...this.inFlight]).then(() => 'done' as const), timedOut]);
      if (result === 'timeout') {
        this.logger.warn({ message: 'FX refresh still running at shutdown', job: FX_REFRESH_JOB, context: { waitedMs: SHUTDOWN_WAIT_MS } });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One refresh right after start-up when the stored rates are missing or older than an hour, so a fresh
   * environment does not wait for the next scheduled hour. Same lock, correlation id and error swallowing as a tick.
   * The read also publishes the stored as_of to the gauges.
   */
  private async bootRun(): Promise<void> {
    try {
      const oldest = await this.pricing.getOldestFxAsOf();
      if (!this.config.get<boolean>('FX_RATE_REFRESH_ON_START', true)) return;
      if (oldest === null || Date.now() - oldest.getTime() > BOOT_REFRESH_AFTER_MS) await this.tick();
    } catch (error) {
      this.logger.error({
        message: 'FX boot check failed',
        job: FX_REFRESH_JOB,
        context: { error: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  /** One tick. Public for the unit spec; the cron callback is this method. Never rejects. */
  tick(): Promise<void> {
    const run = this.runTick();
    this.inFlight.add(run);
    void run.finally(() => this.inFlight.delete(run));
    return run;
  }

  private async runTick(): Promise<void> {
    const correlationId = uuidv7();
    const startedAt = Date.now();
    try {
      await runWithCorrelation(correlationId, async () => {
        this.jobs.recordTick(FX_REFRESH_JOB);
        if (this.running) {
          this.logger.warn({ message: 'FX refresh skipped', job: FX_REFRESH_JOB, correlationId, skipped: 'still_running' });
          return;
        }
        this.running = true;
        try {
          const outcome = await this.lock.run(FX_REFRESH_JOB, () => this.pricing.refreshRates());
          const durationMs = Date.now() - startedAt;
          if (!outcome.acquired) {
            this.logger.warn({ message: 'FX refresh skipped', job: FX_REFRESH_JOB, correlationId, skipped: 'lock_held' });
            return;
          }
          const { outcome: result, pairs, staleHours } = outcome.result;
          // The handler already logged a provider failure at error with its reason tag; one line is enough here.
          if (result === 'PROVIDER_FAILED') {
            this.logger.warn({ message: 'FX refresh finished without a quote', job: FX_REFRESH_JOB, correlationId, outcome: result });
          } else {
            this.logger.log({ message: 'FX refresh finished', job: FX_REFRESH_JOB, correlationId, outcome: result, pairs, staleHours, durationMs });
          }
        } finally {
          this.running = false;
        }
      });
    } catch (error) {
      this.logger.error({
        message: 'FX refresh failed',
        job: FX_REFRESH_JOB,
        correlationId,
        durationMs: Date.now() - startedAt,
        context: { error: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined },
      });
    }
  }
}
