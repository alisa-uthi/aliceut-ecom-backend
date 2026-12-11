/**
 * DEV ONLY seed support. Turns the fixture into the exact rows the loader writes: ids, offers,
 * prices, stock and image keys. Pure and deterministic: the same fixture gives the same plan, byte
 * for byte, on every run (no clock, no Math.random, no database).
 */
import { createHash } from 'node:crypto';

import { convertAmount, listAmountFor, saleAmountFor, type SeedCurrency, V1_CURRENCIES } from './currency';
import type { AccountsFixture, Fixture, FixtureSeller } from './fixture';
import { seedId } from './ids';
import { pickPercent } from './prng';
import { productImageObjectKey } from '../../../libs/contracts';

/** Share of offers that carry a SALE price next to their LIST price (US-P-06). */
export const SALE_PERCENT = 10;
export const SALE_PRNG_SEED = 215;
/** A SALE row needs a bounded window (ck_offer_price_validity_window). Fixed dates keep reruns identical; the end is far out so a demo never expires. */
export const SALE_STARTS_AT = '2026-01-01T00:00:00.000Z';
export const SALE_ENDS_AT = '2099-01-01T00:00:00.000Z';

export interface PlannedCategory {
  id: string;
  parentId: string | null;
  name: string;
  slug: string;
}

export interface PlannedVariant {
  id: string;
  sku: string;
  label: string;
  /** Includes `variantLabel` (ADR-0002). */
  attributes: Record<string, string>;
}

export interface PlannedImage {
  id: string;
  /** An object key under the product-images policy, never a URL. */
  storageKey: string;
  altText: string;
  position: number;
}

export interface PlannedProduct {
  id: string;
  sourceReference: string;
  title: string;
  brand: string;
  description: string;
  categoryId: string;
  categoryPath: [string, string];
  sellerKey: string;
  variants: PlannedVariant[];
  images: PlannedImage[];
}

export interface PlannedPrice {
  id: string;
  priceType: 'LIST' | 'SALE';
  /** NUMERIC(19,4) text. */
  amount: string;
  startsAt: string | null;
  endsAt: string | null;
}

export interface PlannedOffer {
  id: string;
  key: string;
  productRef: string;
  variantId: string;
  sellerKey: string;
  currency: SeedCurrency;
  prices: PlannedPrice[];
  onHandQty: number;
}

export interface SeedPlan {
  categories: PlannedCategory[];
  products: PlannedProduct[];
  offers: PlannedOffer[];
}

/** Stable across reordering of the fixture: depends only on the text. */
function hashOf(text: string): number {
  return createHash('sha256').update(text).digest().readUInt32BE(0);
}

function sellerIndexFor(sourceReference: string, count: number): number {
  return hashOf(sourceReference) % count;
}

export function sellerProfileId(sellerKey: string): string {
  return seedId(`seller-profile:${sellerKey}`);
}

export function userIdForEmail(email: string): string {
  return seedId(`user:${email.toLowerCase()}`);
}

function planCategories(fixture: Fixture): PlannedCategory[] {
  const rows: PlannedCategory[] = [];
  for (const top of fixture.categories) {
    const topId = seedId(`category:${top.slug}`);
    rows.push({ id: topId, parentId: null, name: top.name, slug: top.slug });
    for (const child of top.children) {
      rows.push({ id: seedId(`category:${top.slug}/${child.slug}`), parentId: topId, name: child.name, slug: child.slug });
    }
  }
  return rows;
}

export function buildPlan(fixture: Fixture, accounts: AccountsFixture): SeedPlan {
  const sellers: readonly FixtureSeller[] = accounts.sellers;
  const categories = planCategories(fixture);
  const products: PlannedProduct[] = [];
  const offers: PlannedOffer[] = [];

  fixture.products.forEach((source) => {
    const productId = seedId(`product:${source.source_reference}`);
    const primaryIndex = sellerIndexFor(source.source_reference, sellers.length);
    const primary = sellers[primaryIndex] as FixtureSeller;
    const variants: PlannedVariant[] = source.variants.map((variant) => ({
      id: seedId(`variant:${source.source_reference}:${variant.sku}`),
      sku: variant.sku,
      label: variant.label,
      attributes: { ...variant.attributes, variantLabel: variant.label },
    }));
    const images: PlannedImage[] = Array.from({ length: source.image_count }, (_unused, position) => {
      const imageId = seedId(`image:${source.source_reference}:${position}`);
      return {
        id: imageId,
        storageKey: productImageObjectKey(productId, 'jpg', imageId),
        altText: position === 0 ? source.title : `${source.title} (view ${position + 1})`,
        position,
      };
    });
    products.push({
      id: productId,
      sourceReference: source.source_reference,
      title: source.title,
      brand: source.brand,
      description: source.description,
      categoryId: seedId(`category:${source.category[0]}/${source.category[1]}`),
      categoryPath: source.category,
      sellerKey: primary.key,
      variants,
      images,
    });

    // Every product has one offer from its primary seller; every 4th product is also sold by the next seller (multi-seller PDP).
    const second = sellers[(primaryIndex + 1) % sellers.length] as FixtureSeller;
    const offerSellers = hashOf(`${source.source_reference}:second`) % 4 === 0 ? [primary, second] : [primary];
    offerSellers.forEach((seller, offerIndex) => {
      const key = `${source.source_reference}:${seller.key}`;
      const variant = variants[(hashOf(source.source_reference) + offerIndex) % variants.length] as PlannedVariant;
      const offerId = seedId(`offer:${key}`);
      offers.push({
        id: offerId,
        key,
        productRef: source.source_reference,
        variantId: variant.id,
        sellerKey: seller.key,
        currency: seller.native_currency,
        prices: [
          {
            id: seedId(`price:${key}:LIST`),
            priceType: 'LIST',
            amount: listAmountFor(source.price_usd, seller.native_currency),
            startsAt: null,
            endsAt: null,
          },
        ],
        onHandQty: 0,
      });
    });
  });

  // A random-but-deterministic 10% of offers get a SALE price; no other price type exists in V1.
  const saleKeys = pickPercent(
    offers.map((offer) => offer.key),
    SALE_PERCENT,
    SALE_PRNG_SEED,
  );
    for (const offer of offers) {
    if (saleKeys.has(offer.key)) {
      const list = offer.prices[0] as PlannedPrice;
      offer.prices.push({
        id: seedId(`price:${offer.key}:SALE`),
        priceType: 'SALE',
        amount: saleAmountFor(list.amount, offer.currency),
        startsAt: SALE_STARTS_AT,
        endsAt: SALE_ENDS_AT,
      });
    }
    offer.onHandQty = 8 + (hashOf(`stock:${offer.key}`) % 243);
  }
  return { categories, products, offers };
}

/** The effective amount a buyer pays now: the SALE row when the plan has one (its window is open), else LIST. */
export function effectiveAmount(offer: PlannedOffer): string {
  const chosen = offer.prices.find((price) => price.priceType === 'SALE') ?? offer.prices.find((price) => price.priceType === 'LIST');
  if (chosen === undefined) {
    throw new Error(`Offer ${offer.key} has no LIST price.`);
  }
  return chosen.amount;
}

/** The effective price in each V1 display currency, by the seed's fixed factors (see currency.ts). */
export function displayPrices(offer: PlannedOffer): Record<string, string> {
  const effective = effectiveAmount(offer);
  const out: Record<string, string> = {};
  for (const currency of V1_CURRENCIES) {
    out[currency] = convertAmount(effective, offer.currency, currency);
  }
  return out;
}
