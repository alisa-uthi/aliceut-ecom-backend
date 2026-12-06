import type { LivePrice } from '../services/price-resolver';

/** The slice of an offer pricing needs: whether it can be bought and the one currency it is priced in. */
export interface OfferPricingRecord {
  offerId: string;
  status: string;
  nativeCurrencyCode: string;
}

export interface CurrencyRecord {
  code: string;
  minorUnitScale: number;
  isSellerPriceAllowed: boolean;
}

/** `rate` is the stored NUMERIC(19,8) as a decimal string; it never passes through a JS number. */
export interface FxRateRecord {
  rate: string;
  asOf: Date;
}

/**
 * Port for the reads behind the effective price. The adapter lives in infrastructure; no TypeORM type
 * crosses this interface (module-architecture 5).
 */
export interface IPricingRepository {
  /** Null when the offer does not exist. Status is returned, not filtered, so the caller decides. */
  findOffer(offerId: string): Promise<OfferPricingRecord | null>;
  /** The rows that exist among `codes`; an unknown code is simply absent. */
  findCurrencies(codes: readonly string[]): Promise<CurrencyRecord[]>;
  /** Every row of the offer with `inactive_at IS NULL`, whatever its type or window. */
  findLivePrices(offerId: string): Promise<LivePrice[]>;
  /** The single stored row for the ordered pair, or null. One row per pair, no history. */
  findFxRate(baseCurrencyCode: string, quoteCurrencyCode: string): Promise<FxRateRecord | null>;
}

export const PRICING_REPOSITORY = Symbol('IPricingRepository');
