/**
 * What a list endpoint needs to render display prices it already holds (api-design/pricing.md
 * "Display-currency Fields"): both minor-unit scales and the rate fields, without an offer lookup.
 */
export interface DisplayRate {
  nativeScale: number;
  displayScale: number;
  fxRate: string | null;
  fxAsOf: Date | null;
  fxStale: boolean | null;
}

/** The rates of many native currencies to one display currency, read together (the cart renders several at once). */
export interface DisplayRates {
  /** The display currency's minor-unit scale, always present (also for an empty `natives`). */
  displayScale: number;
  /** One `DisplayRate` per distinct native currency asked for, with the same per-pair semantics as `getDisplayRate`. */
  rates: Map<string, DisplayRate>;
}

/** The one thing other domains (search) may ask pricing for. The pricing app provides it; consumers inject by token. */
export interface DisplayRateReader {
  /** Scales and rate fields for one native to display pair. Rejects with a pricing error for an unsupported currency. */
  getDisplayRate(nativeCurrency: string, displayCurrency: string): Promise<DisplayRate>;
  /**
   * Every pair `native -> display` in ONE currency lookup and ONE FX lookup. Per pair it answers exactly what
   * `getDisplayRate` would (same-currency echo, missing rate is null/null, stale flag, scales). Rejects with a pricing error
   * for an unsupported display currency; a native currency with no currency row is a server fault, as for the single call.
   */
  getDisplayRates(nativeCurrencies: readonly string[], displayCurrency: string): Promise<DisplayRates>;
}

export const PRICING_DISPLAY_RATE_READER = Symbol('PRICING_DISPLAY_RATE_READER');
