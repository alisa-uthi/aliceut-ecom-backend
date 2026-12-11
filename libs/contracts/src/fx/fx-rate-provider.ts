import { AppError } from '@lib/shared';

/** One USD-based quote. `rates` are decimal strings exactly as the provider wrote them: never a JS number. */
export interface UsdQuote {
  asOf: Date;
  rates: Record<string, string>;
  provider: string;
  /** Wanted currencies the provider sent but with an unusable token; the rest of the quote is still good. */
  skippedCodes?: string[];
}

export interface FxRateProvider {
  /** Rejects with `FxProviderError` for every failure. */
  fetchUsdQuote(): Promise<UsdQuote>;
}

export const FX_RATE_PROVIDER = Symbol('FxRateProvider');

/**
 * The FX provider could not give a usable quote (network, timeout, 429, non-2xx, wrong shape, bad rate).
 * `reason` is a short machine tag; the message never carries the URL, which could hold a key.
 */
export class FxProviderError extends AppError {
  readonly code = 'FX_PROVIDER_ERROR';

  readonly reason: string;

  readonly status: number | undefined;

  constructor(reason: string, status?: number) {
    super(`FX provider failed: ${reason}`, { reason, status });
    this.reason = reason;
    this.status = status;
  }
}
