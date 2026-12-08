import { PriceType } from '../value-objects/price-type';

/** A live (`inactive_at IS NULL`) price row of one offer. Amounts stay decimal strings until a Money wraps them. */
export interface LivePrice {
  priceType: string;
  amount: string;
  startsAt: Date | null;
  endsAt: Date | null;
}

export interface ResolvedPrice {
  priceType: PriceType;
  amount: string;
  /** The live LIST amount when a SALE won, for the struck-through original price (US-B-05); otherwise null. */
  compareAtAmount: string | null;
  saleEndsAt: Date | null;
}

type BoundedSale = LivePrice & { startsAt: Date; endsAt: Date };

function isLiveSale(row: LivePrice, now: Date): row is BoundedSale {
  return (
    row.priceType === PriceType.SALE &&
    row.startsAt !== null &&
    row.endsAt !== null &&
    // Half-open [starts_at, ends_at), the same range the database's exclusion constraint compares
    // (tstzrange default bounds). Two adjacent sales therefore never both match at the shared instant.
    row.startsAt.getTime() <= now.getTime() &&
    now.getTime() < row.endsAt.getTime()
  );
}

/**
 * Resolves the effective price of one offer: a SALE inside its window wins, otherwise the LIST row.
 *
 * Resolution takes the price type and the clock only. The requested display currency, the account
 * type and the quantity are not inputs (BRD FR-P-06b): an offer has exactly one pricing currency, so
 * a second currency is a second offer. Returns null when the offer has no live LIST row, because LIST
 * is the fallback and a SALE alone does not make a price.
 */
export function resolveEffectivePrice(rows: readonly LivePrice[], now: Date): ResolvedPrice | null {
  const list = rows.find((row) => row.priceType === PriceType.LIST);
  if (list === undefined) {
    return null;
  }

  // The database refuses overlapping live sales, so at most one matches. Should data ever disagree,
  // the most recently started one wins, which is deterministic and matches a seller's latest intent.
  const sale = rows
    .filter((row): row is BoundedSale => isLiveSale(row, now))
    .sort((a, b) => b.startsAt.getTime() - a.startsAt.getTime())[0];

  if (sale !== undefined) {
    return { priceType: PriceType.SALE, amount: sale.amount, compareAtAmount: list.amount, saleEndsAt: sale.endsAt };
  }
  return { priceType: PriceType.LIST, amount: list.amount, compareAtAmount: null, saleEndsAt: null };
}
