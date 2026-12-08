/** Where the refresh reports the oldest stored rate. The importing app supplies the gauges. */
export interface FxRateMetrics {
  /** The oldest stored `as_of`; null when no rate is stored yet. The app derives the live age from it. */
  setOldestAsOf(asOf: Date | null): void;
}

export const FX_RATE_METRICS = Symbol('FxRateMetrics');
