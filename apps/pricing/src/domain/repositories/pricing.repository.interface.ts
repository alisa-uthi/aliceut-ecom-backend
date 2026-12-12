import type { DomainEvent } from '@lib/platform';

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

/** A live price row tagged with its offer, for the batch read behind the OfferPriceReader contract. */
export interface OfferLivePrice extends LivePrice {
  offerId: string;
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
  /** Every live row of every offer in `offerIds`, in one read. Offers with no live row are simply absent. */
  findLivePricesForOffers(offerIds: readonly string[]): Promise<OfferLivePrice[]>;
  /** The single stored row for the ordered pair, or null. One row per pair, no history. */
  findFxRate(baseCurrencyCode: string, quoteCurrencyCode: string): Promise<FxRateRecord | null>;
  /** The stored rows `base = ANY(bases) AND quote = quoteCurrencyCode`, in ONE read, keyed by base. A pair with no row is absent. */
  findFxRatesToQuote(baseCurrencyCodes: readonly string[], quoteCurrencyCode: string): Promise<Map<string, FxRateRecord>>;
  /** The oldest `as_of` over every stored pair, or null when the table is empty (staleness check). */
  findOldestFxAsOf(): Promise<Date | null>;
  /** The newest `as_of` over every stored pair, or null when the table is empty (unchanged check). */
  findNewestFxAsOf(): Promise<Date | null>;
  /** The stored USD-based rows, for the plausibility check of a new quote. Empty on a first run. */
  findStoredRates(): Promise<FxRateWrite[]>;
  /**
   * ONE transaction: under a transaction-scoped advisory lock, re-read the newest stored `as_of`; if it is
   * already at or after `asOf` write nothing and return false. Otherwise upsert every pair (never over a
   * newer row) and append every event to the outbox with the same transaction handle, and return true.
   * Anything that throws rolls back all of it.
   */
  replaceFxRates(pairs: readonly FxRateWrite[], asOf: Date, provider: string, events: readonly DomainEvent[]): Promise<boolean>;
}

export interface FxRateWrite {
  base: string;
  quote: string;
  /** Decimal string with 8 fractional digits. */
  rate: string;
}

export const PRICING_REPOSITORY = Symbol('IPricingRepository');
