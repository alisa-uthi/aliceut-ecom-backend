/** Where the refresh reports how old the oldest stored rate is. The importing app supplies the gauge. */
export interface FxRateMetrics {
  /** Null when no rate is stored yet. */
  setAgeSeconds(ageSeconds: number | null): void;
}

export const FX_RATE_METRICS = Symbol('FxRateMetrics');
