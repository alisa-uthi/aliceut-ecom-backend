import { Inject, Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';

import {
  INVENTORY_STOCK_READER,
  PRICING_DISPLAY_RATE_READER,
  PRICING_OFFER_PRICE_READER,
  SELLER_DIRECTORY,
  type DisplayRate,
  type DisplayRateReader,
  type OfferPrice,
  type OfferPriceReader,
  type SellerDirectory,
  type StockReader,
} from '@lib/contracts';
import { isUuid, Money } from '@lib/shared';

import { ProductNotFoundError } from '../../domain/errors/catalog-errors';
import {
  CATALOG_REPOSITORY,
  type ICatalogRepository,
  type ImageRecord,
  type OfferRecord,
  type VariantRecord,
} from '../../domain/repositories/catalog.repository.interface';
import { resolveAutoCurrency } from '../../domain/services/display-currency';
import { rankOffers } from '../../domain/services/offer-ranking';
import { readVariantLabel } from '../../domain/services/variant-label';

/** The price of an offer in its own currency. All amounts are wire strings at the currency's minor-unit scale. */
export interface EffectivePriceView {
  amount: string;
  currency: string;
  priceType: 'LIST' | 'SALE';
  compareAtAmount: string | null;
  saleEndsAt: Date | null;
}

/** The `?currency` rendering of the same amount: a browse-time estimate (pricing.md "Display-currency Fields"). */
export interface DisplayPriceView extends EffectivePriceView {
  displayAmount: string | null;
  displayCurrency: string;
  fxRate: string | null;
  fxAsOf: Date | null;
  fxStale: boolean | null;
}

export interface DetailOffer {
  offerId: string;
  sellerId: string;
  sellerName: string;
  variantId: string;
  variantLabel: string | null;
  effectivePrice: EffectivePriceView;
  availableQty: number;
  status: string;
}

export interface ProductDetail {
  id: string;
  title: string;
  brand: string | null;
  description: string | null;
  categoryId: string;
  status: string;
  attributes: Record<string, unknown>;
  variants: VariantRecord[];
  images: ImageRecord[];
  offers: DetailOffer[];
}

export interface ListedOffer {
  id: string;
  sellerId: string;
  sellerName: string;
  variantId: string;
  status: string;
  effectivePrice: DisplayPriceView;
  availableQty: number;
}

export interface OffersQuery {
  /** `?currency=`, already shape-validated. */
  currency: string | undefined;
  /** The raw `Accept-Language` header, read only when `currency` is absent (ADR-0011). */
  acceptLanguage: string | undefined;
}

interface PricedOffer {
  offer: OfferRecord;
  sellerName: string;
  price: OfferPrice;
  availableQty: number;
}

const log = new Logger('ProductsService');
/** FX multiply with headroom beyond the default 20 significant digits (as pricing's fx-pair-deriver). */
const FxDecimal = Decimal.clone({ precision: 60 });

/**
 * api-design/catalog.md "Get product detail" and "Get product offers". Reads only. Prices, sellers and stock
 * belong to other domains and arrive through the libs/contracts ports; this service never reads their tables.
 * The reads of one request are separate queries, not one snapshot: a price or stock change between them can show.
 */
@Injectable()
export class ProductsService {
  constructor(
    @Inject(CATALOG_REPOSITORY) private readonly repository: ICatalogRepository,
    @Inject(PRICING_OFFER_PRICE_READER) private readonly prices: OfferPriceReader,
    @Inject(PRICING_DISPLAY_RATE_READER) private readonly rates: DisplayRateReader,
    @Inject(SELLER_DIRECTORY) private readonly sellers: SellerDirectory,
    @Inject(INVENTORY_STOCK_READER) private readonly stock: StockReader,
  ) {}

  async getProductDetail(productId: string): Promise<ProductDetail> {
    if (!isUuid(productId)) {
      throw new ProductNotFoundError(productId);
    }
    const productRead = this.repository.findActiveProduct(productId);
    const others = Promise.all([
      this.repository.findVariants(productId),
      this.repository.findImages(productId),
      this.loadPricedOffers(productId, (currencies) => this.prices.getCurrencyScales(currencies)),
    ]);
    others.catch(() => undefined); // surfaced below, after the 404 check
    const product = await productRead;
    if (product === null) {
      throw new ProductNotFoundError(productId);
    }
    const [variants, images, { priced, extra: scales }] = await others;
    const variantsById = new Map(variants.map((v) => [v.id, v]));

    const offers: DetailOffer[] = [];
    for (const { offer, sellerName, price, availableQty } of priced) {
      const scale = scales.get(offer.nativeCurrencyCode);
      if (scale === undefined) {
        // No currency row: the amount cannot be rendered. Skip the offer rather than fail the page.
        log.warn(`Offer ${offer.id} skipped: no pricing.currency row for ${offer.nativeCurrencyCode}`);
        continue;
      }
      offers.push({
        offerId: offer.id,
        sellerId: offer.sellerProfileId,
        sellerName,
        // The composite FK (variant_id, product_id) guarantees the variant exists.
        variantId: offer.variantId,
        variantLabel: readVariantLabel(variantsById.get(offer.variantId)?.attributes),
        effectivePrice: toEffectivePrice(price, offer.nativeCurrencyCode, scale),
        availableQty,
        status: offer.status,
      });
    }

    return {
      id: product.id,
      title: product.title,
      brand: product.brand,
      description: product.description,
      categoryId: product.categoryId,
      status: product.status,
      attributes: product.attributes ?? {},
      variants,
      images,
      offers,
    };
  }

  /**
   * Eligible ACTIVE offers, cheapest first in the buyer's display currency. The first element is the default
   * offer (FR-P-05). Ties, and offers with no FX rate to compare, are ordered by offer id (see `rankOffers`).
   * Ranking is on the rounded display amount, the price the buyer sees (spec).
   */
  async getProductOffers(productId: string, query: OffersQuery): Promise<ListedOffer[]> {
    if (!isUuid(productId)) {
      throw new ProductNotFoundError(productId);
    }
    const displayCurrency = query.currency ?? resolveAutoCurrency(query.acceptLanguage);
    const productRead = this.repository.findActiveProduct(productId);
    // Also rejects an unsupported currency with the pricing 422, even when the product has no offers.
    const validation = this.rates.getDisplayRate(displayCurrency, displayCurrency);
    const offersRead = this.loadPricedOffers(productId, (currencies) => this.ratesFor(currencies, displayCurrency, validation));
    validation.catch(() => undefined);
    offersRead.catch(() => undefined);
    if ((await productRead) === null) {
      throw new ProductNotFoundError(productId);
    }
    await validation;
    const { priced, extra: rates } = await offersRead;

    const listed: ListedOffer[] = [];
    for (const { offer, sellerName, price, availableQty } of priced) {
      const native = offer.nativeCurrencyCode;
      const rate = rates.get(native) as DisplayRate;
      listed.push({
        id: offer.id,
        sellerId: offer.sellerProfileId,
        sellerName,
        variantId: offer.variantId,
        status: offer.status,
        effectivePrice: toDisplayPrice(price, native, displayCurrency, rate),
        availableQty,
      });
    }
    return rankOffers(listed.map((offer) => ({ id: offer.id, displayAmount: offer.effectivePrice.displayAmount, offer }))).map((ranked) => ranked.offer);
  }

  /** One display-rate read per distinct native currency; the validation call already answered native == display. */
  private async ratesFor(currencies: readonly string[], displayCurrency: string, validation: Promise<DisplayRate>): Promise<Map<string, DisplayRate>> {
    const out = new Map<string, DisplayRate>();
    await Promise.all(
      currencies.map(async (native) => {
        out.set(native, native === displayCurrency ? await validation : await this.rates.getDisplayRate(native, displayCurrency));
      }),
    );
    return out;
  }

  /**
   * ACTIVE offers of the product from eligible sellers (KYC approved, not suspended) that have a live price.
   * An offer with no stock row is kept with 0 available (never dropped); one with no price cannot be shown.
   * `enrich` runs with the distinct native currencies in the same fan-out as the seller, price and stock reads.
   */
  private async loadPricedOffers<T>(productId: string, enrich: (currencies: string[]) => Promise<T>): Promise<{ priced: PricedOffer[]; extra: T }> {
    const offers = await this.repository.findActiveOffers(productId);
    const currencies = [...new Set(offers.map((o) => o.nativeCurrencyCode))];
    if (offers.length === 0) {
      return { priced: [], extra: await enrich(currencies) };
    }
    const offerIds = offers.map((o) => o.id);
    const [eligible, prices, quantities, extra] = await Promise.all([
      this.sellers.findEligibleSellers([...new Set(offers.map((o) => o.sellerProfileId))]),
      this.prices.getOfferPrices(offerIds),
      this.stock.getAvailableQuantities(offerIds),
      enrich(currencies),
    ]);
    const sellerNames = new Map(eligible.map((s) => [s.sellerId, s.businessName]));

    const priced: PricedOffer[] = [];
    for (const offer of offers) {
      const sellerName = sellerNames.get(offer.sellerProfileId);
      const price = prices.get(offer.id);
      if (sellerName !== undefined && price !== undefined) {
        priced.push({ offer, sellerName, price, availableQty: quantities.get(offer.id) ?? 0 });
      }
    }
    return { priced, extra };
  }
}

function toEffectivePrice(price: OfferPrice, currency: string, scale: number): EffectivePriceView {
  return {
    amount: Money.of(price.amount, currency).toWire(scale),
    currency,
    priceType: price.priceType,
    compareAtAmount: price.compareAtAmount === null ? null : Money.of(price.compareAtAmount, currency).toWire(scale),
    saleEndsAt: price.saleEndsAt,
  };
}

function toDisplayPrice(price: OfferPrice, currency: string, displayCurrency: string, rate: DisplayRate): DisplayPriceView {
  const base = toEffectivePrice(price, currency, rate.nativeScale);
  // Same currency: echo the amount; fxRate stays null (pricing.md "Display-currency Fields").
  // Different: converted once, rounded once with the display currency's scale; null when no FX row exists.
  const displayAmount =
    currency === displayCurrency
      ? base.amount
      : rate.fxRate === null
        ? null
        : Money.of(new FxDecimal(price.amount).mul(rate.fxRate), displayCurrency).toWire(rate.displayScale);
  return { ...base, displayAmount, displayCurrency, fxRate: rate.fxRate, fxAsOf: rate.fxAsOf, fxStale: rate.fxStale };
}
