/** One USD-based quote. `rates` are decimal strings exactly as the provider wrote them: never a JS number. */
export interface UsdQuote {
  asOf: Date;
  rates: Record<string, string>;
  provider: string;
}

export interface FxRateProvider {
  /** Rejects with `FxProviderError` for every failure. */
  fetchUsdQuote(): Promise<UsdQuote>;
}

export const FX_RATE_PROVIDER = Symbol('FxRateProvider');
