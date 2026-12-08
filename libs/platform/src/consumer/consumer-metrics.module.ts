import { Module } from '@nestjs/common';

import { ConsumerMetrics } from './consumer-metrics';
import { MetricsModule } from '../metrics/metrics.module';


/** The consumer gauge. WorkerStateRegistry is the global one of HealthModule.forConsumer(). */
@Module({
  imports: [MetricsModule],
  providers: [ConsumerMetrics],
})
export class ConsumerMetricsModule {}
