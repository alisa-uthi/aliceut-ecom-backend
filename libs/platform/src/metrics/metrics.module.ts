import { Module, type OnModuleInit } from '@nestjs/common';

import { MetricsRegistry } from './metrics.registry';

/**
 * The Prometheus registry of one process, shared by `api` and `workers`. It enables the default
 * process metrics (prefixed `aliceut_`); anything process-specific (the outbox and consumer gauges
 * of `workers`) is registered by that app against the same MetricsRegistry. The route itself is
 * mounted with `mountMetricsRoute` in each app's bootstrap.
 */
@Module({
  providers: [MetricsRegistry],
  exports: [MetricsRegistry],
})
export class MetricsModule implements OnModuleInit {
  constructor(private readonly registry: MetricsRegistry) {}

  onModuleInit(): void {
    this.registry.enableDefaultMetrics();
  }
}
