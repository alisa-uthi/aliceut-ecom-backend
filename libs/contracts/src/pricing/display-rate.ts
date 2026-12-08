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

/** The one thing other domains (search) may ask pricing for. The pricing app provides it; consumers inject by token. */
export interface DisplayRateReader {
  /** Scales and rate fields for one native to display pair. Rejects with a pricing error for an unsupported currency. */
  getDisplayRate(nativeCurrency: string, displayCurrency: string): Promise<DisplayRate>;
}

export const PRICING_DISPLAY_RATE_READER = Symbol('PRICING_DISPLAY_RATE_READER');
