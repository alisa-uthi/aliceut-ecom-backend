import Decimal from 'decimal.js';

import { Money } from '@lib/shared';

/** FX multiply with headroom beyond the default 20 significant digits (as pricing's fx-pair-deriver). */
const FxDecimal = Decimal.clone({ precision: 60 });

export interface LineInput {
  id: string;
  offerId: string;
  quantity: number;
}

export interface OfferInfo {
  sellerProfileId: string;
  nativeCurrencyCode: string;
  status: string;
  productTitle: string;
  variantLabel: string | null;
}

export interface PriceInfo {
  priceType: 'LIST' | 'SALE';
  /** The stored decimal string, unrounded. */
  amount: string;
}

/** Scales and rate fields for one native to display pair (the pricing `DisplayRate` shape). */
export interface RateInfo {
  nativeScale: number;
  displayScale: number;
  fxRate: string | null;
  fxAsOf: Date | null;
  fxStale: boolean | null;
}

export interface CartViewInput {
  cartId: string;
  updatedAt: Date;
  displayCurrency: string;
  displayScale: number;
  lines: readonly LineInput[];
  offers: ReadonlyMap<string, OfferInfo>;
  prices: ReadonlyMap<string, PriceInfo>;
  /** By native currency code. */
  rates: ReadonlyMap<string, RateInfo>;
  /** Eligible sellers only: a seller absent here is not purchasable from. */
  sellerNames: ReadonlyMap<string, string>;
  availableQty: ReadonlyMap<string, number>;
}

export type UnavailableReason = 'OFFER_INACTIVE' | 'OFFER_REMOVED' | 'OFFER_FLAGGED' | 'SELLER_INELIGIBLE' | 'NO_PRICE';

export interface FxFields {
  fxAsOf: Date | null;
  fxStale: boolean | null;
}

export interface LineView {
  id: string;
  offerId: string;
  productTitle: string;
  variantLabel: string | null;
  sellerId: string | null;
  sellerName: string | null;
  quantity: number;
  effectivePrice: ({ amount: string; currency: string; priceType: 'LIST' | 'SALE'; displayAmount: string | null; displayCurrency: string; fxRate: string | null } & FxFields) | null;
  lineTotal: ({ amount: string; currency: string; displayAmount: string | null; displayCurrency: string } & FxFields) | null;
  availableQty: number;
  offerStatus: string;
  /** True when the line cannot be bought: it is excluded from groups and totals, and checkout skips it. */
  stale: boolean;
  unavailableReason: UnavailableReason | null;
}

export interface GroupView extends FxFields {
  sellerId: string;
  sellerName: string;
  currency: string;
  cartItemIds: string[];
  subtotal: string;
  displaySubtotal: string | null;
  displayCurrency: string;
}

export interface TotalView extends FxFields {
  displayAmount: string;
  displayCurrency: string;
  complete: boolean;
}

export interface CartView {
  id: string;
  displayCurrency: string;
  items: LineView[];
  groups: GroupView[];
  itemSubtotal: TotalView;
  shippingTotal: { displayAmount: string; displayCurrency: string };
  taxTotal: { displayAmount: string; displayCurrency: string };
  grandTotal: TotalView;
  updatedAt: Date;
}

const REASON_BY_STATUS: Readonly<Record<string, UnavailableReason>> = { INACTIVE: 'OFFER_INACTIVE', REMOVED: 'OFFER_REMOVED', FLAGGED: 'OFFER_FLAGGED' };

function unavailableReason(offer: OfferInfo | undefined, sellerName: string | undefined, price: PriceInfo | undefined): UnavailableReason | null {
  if (offer === undefined) {
    return 'OFFER_REMOVED';
  }
  if (offer.status !== 'ACTIVE') {
    return REASON_BY_STATUS[offer.status] ?? 'OFFER_REMOVED';
  }
  if (sellerName === undefined) {
    return 'SELLER_INELIGIBLE';
  }
  return price === undefined ? 'NO_PRICE' : null;
}

interface Converted extends FxFields {
  display: string | null;
  fxRate: string | null;
}

/**
 * Converts an exact native amount once, rounding half-up at the display scale (ADR-0008). Same currency: echo, no rate.
 * No rate row: the display amount is null, and fxAsOf and fxStale are null (pricing.md "Display-currency Fields").
 */
function convert(exactNative: Decimal, nativeWire: string, native: string, display: string, rate: RateInfo): Converted {
  if (native === display) {
    return { display: nativeWire, fxRate: null, fxAsOf: null, fxStale: false };
  }
  if (rate.fxRate === null) {
    return { display: null, fxRate: null, fxAsOf: null, fxStale: null };
  }
  return { display: Money.of(new FxDecimal(exactNative).mul(rate.fxRate), display).toWire(rate.displayScale), fxRate: rate.fxRate, fxAsOf: rate.fxAsOf, fxStale: rate.fxStale };
}

/**
 * api-design/cart.md "Get cart": live-resolved lines, per seller/currency groups, and the display-currency totals. Pure:
 * every figure is computed here in `decimal.js` and returned as a string, so no client does money arithmetic (FR-P-04a).
 *
 * Decisions where the spec is silent:
 *  - A stale line (offer not ACTIVE, seller not eligible, or no live price) stays in `items`, flagged, and is left out of
 *    `groups` and every total: checkout skips it, so the preview must not count it.
 *  - A line total is rounded once at the native scale, and once from the exact unit price at the display scale. A group
 *    subtotal is the sum of its rounded line totals, so the figures the buyer sees add up.
 */
export function buildCartView(input: CartViewInput): CartView {
  const { displayCurrency, displayScale } = input;
  const items: LineView[] = [];
  const groups = new Map<string, { view: GroupView; native: Decimal; display: Decimal | null; fx: FxFields[] }>();

  for (const line of input.lines) {
    const offer = input.offers.get(line.offerId);
    const price = input.prices.get(line.offerId);
    const sellerName = offer === undefined ? undefined : input.sellerNames.get(offer.sellerProfileId);
    const reason = unavailableReason(offer, sellerName, price);
    const native = offer?.nativeCurrencyCode;
    const rate = native === undefined ? undefined : input.rates.get(native);

    let effectivePrice: LineView['effectivePrice'] = null;
    let lineTotal: LineView['lineTotal'] = null;
    if (offer !== undefined && native !== undefined && price !== undefined && rate !== undefined) {
      const unit = new FxDecimal(price.amount);
      const unitWire = Money.of(unit, native).toWire(rate.nativeScale);
      const unitFx = convert(unit, unitWire, native, displayCurrency, rate);
      const totalExact = new FxDecimal(unit).mul(line.quantity);
      const totalWire = Money.of(totalExact, native).toWire(rate.nativeScale);
      const totalFx = convert(totalExact, totalWire, native, displayCurrency, rate);
      effectivePrice = {
        amount: unitWire,
        currency: native,
        priceType: price.priceType,
        displayAmount: unitFx.display,
        displayCurrency,
        fxRate: unitFx.fxRate,
        fxAsOf: unitFx.fxAsOf,
        fxStale: unitFx.fxStale,
      };
      lineTotal = { amount: totalWire, currency: native, displayAmount: totalFx.display, displayCurrency, fxAsOf: totalFx.fxAsOf, fxStale: totalFx.fxStale };

      if (reason === null) {
        const key = `${offer.sellerProfileId}|${native}`;
        const group = groups.get(key) ?? {
          view: { sellerId: offer.sellerProfileId, sellerName: sellerName ?? '', currency: native, cartItemIds: [], subtotal: '', displaySubtotal: null, displayCurrency, fxAsOf: null, fxStale: native === displayCurrency ? false : null },
          native: new FxDecimal(0),
          display: new FxDecimal(0),
          fx: [],
        };
        group.view.cartItemIds.push(line.id);
        group.native = group.native.plus(totalWire);
        group.display = group.display === null || totalFx.display === null ? null : group.display.plus(totalFx.display);
        group.fx.push({ fxAsOf: totalFx.fxAsOf, fxStale: totalFx.fxStale });
        groups.set(key, group);
      }
    }

    items.push({
      id: line.id,
      offerId: line.offerId,
      productTitle: offer?.productTitle ?? '',
      variantLabel: offer?.variantLabel ?? null,
      sellerId: offer?.sellerProfileId ?? null,
      sellerName: sellerName ?? null,
      quantity: line.quantity,
      effectivePrice,
      lineTotal,
      availableQty: input.availableQty.get(line.offerId) ?? 0,
      offerStatus: offer?.status ?? 'REMOVED',
      stale: reason !== null,
      unavailableReason: reason,
    });
  }

  const groupViews: GroupView[] = [];
  for (const group of groups.values()) {
    const scale = input.rates.get(group.view.currency)?.nativeScale ?? displayScale;
    group.view.subtotal = Money.of(group.native, group.view.currency).toWire(scale);
    if (group.display !== null) {
      group.view.displaySubtotal = Money.of(group.display, displayCurrency).toWire(displayScale);
      const stamps = group.fx.map((f) => f.fxAsOf).filter((d): d is Date => d !== null);
      group.view.fxAsOf = stamps.length === 0 ? null : new Date(Math.min(...stamps.map((d) => d.getTime())));
      group.view.fxStale = group.fx.some((f) => f.fxStale === true);
    }
    groupViews.push(group.view);
  }

  const itemSubtotal = sumGroups(groupViews, displayCurrency, displayScale);
  const zero = Money.zero(displayCurrency).toWire(displayScale);
  return {
    id: input.cartId,
    displayCurrency,
    items,
    groups: groupViews,
    itemSubtotal,
    // V1: structural zeroes (cart.md "Field semantics"). There is no shipping rate table and no tax engine to compute from.
    shippingTotal: { displayAmount: zero, displayCurrency },
    taxTotal: { displayAmount: zero, displayCurrency },
    // grandTotal = itemSubtotal + shipping + tax, summed here; it inherits the item subtotal's fx fields and `complete`.
    grandTotal: { ...itemSubtotal, displayAmount: Money.of(new FxDecimal(itemSubtotal.displayAmount).plus(zero).plus(zero), displayCurrency).toWire(displayScale) },
    updatedAt: input.updatedAt,
  };
}

/** cart.md `itemSubtotal`: the sum of every group's displaySubtotal; the oldest rate governs; incomplete when a group could not convert. */
function sumGroups(groups: readonly GroupView[], displayCurrency: string, displayScale: number): TotalView {
  let sum = new FxDecimal(0);
  let complete = true;
  const stamps: number[] = [];
  let stale = false;
  for (const group of groups) {
    if (group.displaySubtotal === null) {
      complete = false;
      continue;
    }
    sum = sum.plus(group.displaySubtotal);
    if (group.fxAsOf !== null) {
      stamps.push(group.fxAsOf.getTime());
    }
    stale = stale || group.fxStale === true;
  }
  return {
    displayAmount: Money.of(sum, displayCurrency).toWire(displayScale),
    displayCurrency,
    fxAsOf: stamps.length === 0 ? null : new Date(Math.min(...stamps)),
    fxStale: stale,
    complete,
  };
}
