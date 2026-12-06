/** Tunables the pricing module reads, supplied by the module so the application layer never touches ConfigService. */
export interface PricingOptions {
  /** `FX_STALE_AFTER_HOURS` (default 24): a stored FX rate older than this is returned marked stale. */
  fxStaleAfterHours: number;
}

export const PRICING_OPTIONS = Symbol('PricingOptions');

/** The clock price resolution reads, injected so a SALE window is testable without faking global time. */
export type PricingClock = () => Date;
export const PRICING_CLOCK = Symbol('PricingClock');
