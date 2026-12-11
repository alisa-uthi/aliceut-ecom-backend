import type { EventEnvelope, OfferChangedPayload, OfferPriceRef } from '@lib/contracts';
import type { OfferEntry, ProductIndexWriter } from '@lib/contracts';
import { SearchIndexingError } from '@lib/contracts';

import { isSupportedCurrency, SUPPORTED_CURRENCIES } from '../../index/products-index.mapping';
import { defineSearchConsumer } from '../search-consumer';

export interface EffectivePrice {
  amount: string;
  priceType: 'LIST' | 'SALE';
  compareAtAmount: string | null;
}

/** A bound that is present but unparseable would make every comparison false, so it is a dead letter, not a silent "not live". */
function parseBound(value: string | null, fallback: number, name: string): number {
  if (value === null) {
    return fallback;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new SearchIndexingError(`offer.changed price row carries an unparseable ${name} "${value}"`, false);
  }
  return parsed;
}

function isLive(price: OfferPriceRef, now: Date): boolean {
  const at = now.getTime();
  const from = parseBound(price.starts_at, Number.NEGATIVE_INFINITY, 'starts_at');
  const to = parseBound(price.ends_at, Number.POSITIVE_INFINITY, 'ends_at');
  return from <= at && at < to;
}

/**
 * Effective price by price type and current time only (BRD FR-P-06b): a live SALE row, else the
 * LIST row. Amounts stay decimal strings; nothing here parses or adds them.
 */
export function resolveEffectivePrice(prices: readonly OfferPriceRef[], now: Date): EffectivePrice {
  const list = prices.find((price) => price.price_type === 'LIST');
  if (list === undefined) {
    throw new SearchIndexingError('offer.changed carries no LIST price row, so there is no effective price', false);
  }
  const sale = prices.find((price) => price.price_type === 'SALE' && isLive(price, now));
  return sale === undefined
    ? { amount: list.amount, priceType: 'LIST', compareAtAmount: null }
    : { amount: sale.amount, priceType: 'SALE', compareAtAmount: list.amount };
}

/** V1 currencies only (the mapping is strict), plus the offer's own currency at its effective price. */
function buildDisplayPrices(supplied: Record<string, string>, nativeCurrency: string, amount: string): Record<string, string> {
  const prices: Record<string, string> = {};
  for (const currency of SUPPORTED_CURRENCIES) {
    const value = supplied[currency];
    if (value !== undefined) {
      prices[currency] = value;
    }
  }
  if (isSupportedCurrency(nativeCurrency)) {
    prices[nativeCurrency] = amount;
  }
  return prices;
}

/**
 * offer.changed: one offers[] entry, replaced while ACTIVE. A non-ACTIVE offer keeps its entry (and with it
 * the inventory-owned available_qty) and only changes its status, so reactivating it needs no inventory event.
 */
export async function handleOfferChanged(
  event: EventEnvelope<OfferChangedPayload>,
  writer: ProductIndexWriter,
  now: () => Date = () => new Date(),
): Promise<void> {
  const p = event.payload;
  if (p.status !== 'ACTIVE') {
    await writer.setOfferStatus(p.product_id, p.offer_id, p.status, event.occurred_at);
    return;
  }
  const price = resolveEffectivePrice(p.prices, now());
  const entry: OfferEntry = {
    offer_id: p.offer_id,
    seller_profile_id: p.seller_id,
    seller_name: p.seller_name,
    seller_active: p.seller_active,
    status: p.status,
    native_currency_code: p.currency_code,
    amount: price.amount,
    price_type: price.priceType,
    compare_at_amount: price.compareAtAmount,
    display_prices: buildDisplayPrices(p.display_prices, p.currency_code, price.amount),
  };
  await writer.mergeOffer(p.product_id, entry, event.occurred_at);
}

/** search.offer-changed reads offer.changed. */
export const offerChangedConsumer = defineSearchConsumer<OfferChangedPayload>('search.offer-changed', 'offer.changed', (event, writer) => handleOfferChanged(event, writer));
