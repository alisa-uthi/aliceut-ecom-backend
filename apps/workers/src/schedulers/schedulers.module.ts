import { Module, type OnApplicationBootstrap } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { DataSource } from 'typeorm';

import { PricingJobsModule } from '@lib/pricing';

import { FxRateMetricsModule } from './fx-rate-metrics.module';
import { FxRateScheduler } from './fx-rate.scheduler';
import { JobLock } from './job-lock';
import { JobRegistry } from './job-registry';

/**
 * The scheduled jobs of the workers process. `ScheduleModule.forRoot()` is imported here and nowhere else.
 * Needs the global DataSource, ConfigService and the WorkerStateRegistry of HealthModule.forWorkers().
 */
@Module({
  imports: [ScheduleModule.forRoot(), FxRateMetricsModule, PricingJobsModule],
  providers: [
    JobRegistry,
    JobLock,
    FxRateScheduler,
  ],
})
export class SchedulersModule implements OnApplicationBootstrap {
  constructor(
    private readonly registry: JobRegistry,
    private readonly dataSource: DataSource,
  ) {}

  /** Every job registered itself in its own onModuleInit, so by now the list is complete. */
  async onApplicationBootstrap(): Promise<void> {
    await this.registry.assertDistinctLockKeys(async (name) => {
      const rows = await this.dataSource.query<Array<{ hash: number }>>('SELECT hashtext($1) AS hash', [name]);
      return Number(rows[0]?.hash);
    });
  }
}
