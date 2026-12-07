import { Injectable } from '@nestjs/common';
import type { Gauge } from 'prom-client';

import { MetricsRegistry } from '@lib/platform';
import type { FxRateMetrics } from '@lib/pricing';

/** MetricsRegistry enforces the `aliceut_` prefix (observability.md 6), so the gauge of the spec is exposed under it. */
export const FX_RATE_AGE_METRIC = 'aliceut_fx_rate_age_seconds';

/**
 * `FxRateMetrics` backed by a gauge on the app's existing MetricsRegistry. No label. Null (no row stored)
 * removes the series: an absent series reads as "no data", a 0 would read as "fresh".
 */
@Injectable()
export class PrometheusFxRateMetrics implements FxRateMetrics {
  private readonly gauge: Gauge<string>;

  constructor(metrics: MetricsRegistry) {
    this.gauge = metrics.gauge({ name: FX_RATE_AGE_METRIC, help: 'Age in seconds of the oldest stored FX rate; alert when above FX_STALE_AFTER_HOURS' });
  }

  setAgeSeconds(ageSeconds: number | null): void {
    if (ageSeconds === null) this.gauge.remove();
    else this.gauge.set(ageSeconds);
  }
}
