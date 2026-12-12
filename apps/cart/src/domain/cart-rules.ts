/** cart.md "Add item": at most 50 distinct offers per cart. */
export const MAX_DISTINCT_OFFERS = 50;
/**
 * Sanity bound on one request, so the INT column cannot overflow. cart.md sets no per-line cap beyond live stock;
 * stock is the real limit and is checked on every write.
 */
export const MAX_REQUEST_QUANTITY = 100_000;

export type AddDecision = { kind: 'OK' } | { kind: 'EXCEEDS_STOCK'; available: number } | { kind: 'LIMIT' };

/**
 * cart.md "Add item": the request ADDS to the stored quantity. The total is checked against live stock first, then a new
 * offer against the 50-offer limit (an offer already in the cart is always allowed).
 */
export function decideAdd(existingQty: number | undefined, distinctCount: number, add: number, available: number): AddDecision {
  if ((existingQty ?? 0) + add > available) {
    return { kind: 'EXCEEDS_STOCK', available };
  }
  if (existingQty === undefined && distinctCount >= MAX_DISTINCT_OFFERS) {
    return { kind: 'LIMIT' };
  }
  return { kind: 'OK' };
}

export interface GuestItem {
  offerId: string;
  quantity: number;
}

/** What the ports said about an offer at merge time. */
export interface LiveOffer {
  /** ACTIVE offer, eligible seller and a live price. */
  purchasable: boolean;
  availableQty: number;
  productTitle: string;
}

export type SkipReason = 'OFFER_UNAVAILABLE' | 'OUT_OF_STOCK' | 'CART_LIMIT_REACHED';

export interface MergeReport {
  addedCount: number;
  cappedItems: Array<{ offerId: string; productTitle: string; requestedQty: number; appliedQty: number }>;
  skippedItems: Array<{ offerId: string; productTitle: string | null; reason: SkipReason }>;
}

export interface MergePlan {
  /** Absolute quantities to store, computed against the quantities the plan was given. */
  writes: Array<{ offerId: string; quantity: number }>;
  report: MergeReport;
}

/** The same offer sent twice in one body is one guest line: quantities are summed, first position kept. */
export function dedupeGuestItems(items: readonly GuestItem[]): GuestItem[] {
  const byOffer = new Map<string, number>();
  for (const item of items) {
    byOffer.set(item.offerId, (byOffer.get(item.offerId) ?? 0) + item.quantity);
  }
  return [...byOffer].map(([offerId, quantity]) => ({ offerId, quantity }));
}

/**
 * cart.md "Merge guest cart": quantities are summed per offer and capped at live stock.
 *  - not ACTIVE / ineligible / unpriced: skipped OFFER_UNAVAILABLE. available 0: skipped OUT_OF_STOCK.
 *  - already in the cart: applied = MIN(server + guest, available), but never below the server quantity ("a merge never
 *    lowers the server quantity"; the spec's formula alone would, when stock fell below the stored quantity).
 *  - new offer: applied = MIN(guest, available), unless the cart already holds 50 offers: skipped CART_LIMIT_REACHED.
 * `addedCount` counts new lines only, as the spec sequence does. Pure: the caller supplies the quantities read under lock.
 */
export function planMerge(existing: ReadonlyMap<string, number>, guestItems: readonly GuestItem[], live: ReadonlyMap<string, LiveOffer>): MergePlan {
  const writes: MergePlan['writes'] = [];
  const report: MergeReport = { addedCount: 0, cappedItems: [], skippedItems: [] };
  let distinct = existing.size;

  for (const { offerId, quantity } of dedupeGuestItems(guestItems)) {
    const offer = live.get(offerId);
    if (offer === undefined || !offer.purchasable) {
      report.skippedItems.push({ offerId, productTitle: offer?.productTitle ?? null, reason: 'OFFER_UNAVAILABLE' });
      continue;
    }
    if (offer.availableQty <= 0) {
      report.skippedItems.push({ offerId, productTitle: offer.productTitle, reason: 'OUT_OF_STOCK' });
      continue;
    }
    const serverQty = existing.get(offerId);
    if (serverQty !== undefined) {
      const requestedQty = serverQty + quantity;
      const appliedQty = Math.max(serverQty, Math.min(requestedQty, offer.availableQty));
      if (appliedQty !== serverQty) {
        writes.push({ offerId, quantity: appliedQty });
      }
      if (appliedQty < requestedQty) {
        report.cappedItems.push({ offerId, productTitle: offer.productTitle, requestedQty, appliedQty });
      }
    } else if (distinct < MAX_DISTINCT_OFFERS) {
      const appliedQty = Math.min(quantity, offer.availableQty);
      writes.push({ offerId, quantity: appliedQty });
      distinct += 1;
      report.addedCount += 1;
      if (appliedQty < quantity) {
        report.cappedItems.push({ offerId, productTitle: offer.productTitle, requestedQty: quantity, appliedQty });
      }
    } else {
      report.skippedItems.push({ offerId, productTitle: offer.productTitle, reason: 'CART_LIMIT_REACHED' });
    }
  }
  return { writes, report };
}
