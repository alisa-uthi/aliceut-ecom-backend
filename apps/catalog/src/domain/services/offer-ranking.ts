import Decimal from 'decimal.js';

export interface RankableOffer {
  id: string;
  /** The price in the buyer's display currency, already rounded for display, or null when no FX rate exists. */
  displayAmount: string | null;
}

/**
 * Orders offers for the buyer, cheapest first (FR-P-05, US-P-05). The first element is the default offer.
 *
 * 1. Lowest `displayAmount`: the price the buyer sees, in their currency (converted when needed).
 * 2. An offer with no `displayAmount` (no FX rate for its pair) cannot be compared, so it sorts after
 *    every priced one.
 * 3. Ties, including the all-unpriced case, go to the lower offer id. Offer ids are UUIDv7, so that is the
 *    offer listed first, and the order never depends on row order, locale or the clock.
 */
export function rankOffers<T extends RankableOffer>(offers: readonly T[]): T[] {
  return [...offers].sort((a, b) => {
    if (a.displayAmount !== null && b.displayAmount !== null) {
      const byPrice = new Decimal(a.displayAmount).comparedTo(b.displayAmount);
      if (byPrice !== 0) {
        return byPrice;
      }
    } else if (a.displayAmount !== null) {
      return -1;
    } else if (b.displayAmount !== null) {
      return 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
