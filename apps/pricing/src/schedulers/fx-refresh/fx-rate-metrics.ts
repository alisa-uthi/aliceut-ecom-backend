import { Injectable } from '@nestjs/common';
import type { Gauge } from 'prom-client';

import { MetricsRegistry } from '@lib/platform';

import type { FxRateMetrics } from './fx-rate-metrics.port';

/** MetricsRegistry enforces the `aliceut_` prefix (observability.md 6), so the gauges of the spec are exposed under it. */
export const FX_RATE_AGE_METRIC = 'aliceut_fx_rate_age_seconds';
export const FX_RATE_AS_OF_METRIC = 'aliceut_fx_rate_as_of_timestamp_seconds';

/**
 * `FxRateMetrics` backed by two gauges on the app's MetricsRegistry. No label. The as_of gauge is set at each
 * run; the age gauge is computed in its `collect` callback as now minus the last known oldest as_of, so it
 * keeps growing between ticks and when the worker stalls. Null (no row stored) removes both series: an absent
 * series reads as "no data", a 0 would read as "fresh".
 */
@Injectable()
export class PrometheusFxRateMetrics implements FxRateMetrics {
  private readonly asOfGauge: Gauge<string>;
  private oldestAsOf: Date | null = null;

  constructor(metrics: MetricsRegistry) {
    this.asOfGauge = metrics.gauge({ name: FX_RATE_AS_OF_METRIC, help: 'Epoch seconds of the oldest stored FX rate as_of' });
    metrics.gauge({
      name: FX_RATE_AGE_METRIC,
      help: 'Age in seconds of the oldest stored FX rate, live at scrape time; alert when above FX_STALE_AFTER_HOURS',
      collect: (gauge) => {
        if (this.oldestAsOf === null) gauge.remove();
        else gauge.set(Math.max(0, Math.floor((Date.now() - this.oldestAsOf.getTime()) / 1000)));
      },
    });
  }

  setOldestAsOf(asOf: Date | null): void {
    this.oldestAsOf = asOf;
    if (asOf === null) this.asOfGauge.remove();
    else this.asOfGauge.set(Math.floor(asOf.getTime() / 1000));
  }
}
