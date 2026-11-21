import { Module } from '@nestjs/common';

import { MetricsModule } from '@lib/platform';

import { WorkersMetrics } from './workers-metrics';

/** The workers-only gauges. WorkerStateRegistry is the global one of HealthModule.forWorkers(). */
@Module({
  imports: [MetricsModule],
  providers: [WorkersMetrics],
})
export class WorkersMetricsModule {}
