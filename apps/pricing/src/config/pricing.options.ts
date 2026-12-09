/** Tunables the pricing module reads, supplied by the module so the application layer never touches ConfigService. */
export interface PricingOptions {
  /** `FX_STALE_AFTER_HOURS` (default 36): a stored FX rate older than this is returned marked stale. */
  fxStaleAfterHours: number;
}

export const PRICING_OPTIONS = Symbol('PricingOptions');

/** The clock price resolution reads, injected so a SALE window is testable without faking global time. */
export type PricingClock = () => Date;
export const PRICING_CLOCK = Symbol('PricingClock');

/** What the jobs module adds for the FX refresh; the API's PricingModule does not supply these. */
export interface PricingJobsOptions extends PricingOptions {
  /** `FX_PROVIDER_URL`, a keyless endpoint answering the open.er-api.com shape. */
  fxProviderUrl: string;
  /** `FX_PROVIDER_TIMEOUT_MS`. */
  fxProviderTimeoutMs: number;
  /** `FX_MAX_MOVE_FACTOR` (default 1.5): a quote moving any stored USD rate by more than this factor is rejected. */
  fxMaxMoveFactor: number;
}
