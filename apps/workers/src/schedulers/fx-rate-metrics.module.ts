import { Global, Module } from '@nestjs/common';

import { MetricsModule } from '@lib/platform';
import { FX_RATE_METRICS } from '@lib/pricing';

import { PrometheusFxRateMetrics } from './fx-rate-metrics';

/**
 * Global so `PricingJobsModule` (a separate module, owned by the pricing lib) can resolve the
 * `FX_RATE_METRICS` port this app implements: a provider is otherwise invisible to a module it imports.
 */
@Global()
@Module({
  imports: [MetricsModule],
  providers: [{ provide: FX_RATE_METRICS, useClass: PrometheusFxRateMetrics }],
  exports: [FX_RATE_METRICS],
})
export class FxRateMetricsModule {}
