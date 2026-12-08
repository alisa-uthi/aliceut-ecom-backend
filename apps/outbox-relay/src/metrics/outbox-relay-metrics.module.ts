import { Module } from '@nestjs/common';

import { MetricsModule } from '@lib/platform';

import { OutboxRelayMetrics } from './outbox-relay-metrics';

/** The outbox gauges. WorkerStateRegistry is the global one of HealthModule.forRelay(). */
@Module({
  imports: [MetricsModule],
  providers: [OutboxRelayMetrics],
})
export class OutboxRelayMetricsModule {}
