import { createHash } from 'node:crypto';

import { Inject, Injectable, Logger } from '@nestjs/common';
import Decimal from 'decimal.js';

import { PRICING_DISPLAY_RATE_READER, PRODUCT_SEARCH_CLIENT, type IProductSearchClient, type ProductHit, type DisplayRate, type DisplayRateReader } from '@lib/contracts';
import {
  buildCursorPage,
  decodeCursor,
  Money,
  type CursorPage,
  type CursorSchema,
  type CursorValues,
} from '@lib/shared';

import { BASE_PRICE_CURRENCY, buildProductSearchRequest, type ProductSortBy } from './product-search.query';

export interface ProductSearchParams {
  q: string | undefined;
  /** Category slug (ADR-0005). */
  category?: string | undefined;
  /** Decimal strings in `currency`. */
  priceMin?: string | undefined;
  priceMax?: string | undefined;
  inStock?: boolean | undefined;
  sortBy?: ProductSortBy | undefined;
  /** The buyer's display currency; also the currency of the price filter and the price sorts. */
  currency: string;
  limit: number;
  cursor: string | undefined;
}

export interface LowestOffer {
  offerId: string;
  amount: string;
  currency: string;
  priceType: string;
  compareAtAmount: string | null;
  displayAmount: string | null;
  displayCurrency: string;
  fxRate: string | null;
  fxAsOf: Date | null;
  fxStale: boolean | null;
}

export interface ProductSearchResult {
  productId: string;
  title: string;
  brand: string;
  categoryId: string;
  categoryPath: string[];
  images: Array<{ storageKey: string }>;
  lowestOffer: LowestOffer;
  inStock: boolean;
  score: number;
}

export interface CategoryFacet {
  id: string;
  slug: string;
  name: string;
  count: number;
}

export interface PriceRangeFacet {
  min: string | null;
  max: string | null;
  currency: string;
  displayMin: string | null;
  displayMax: string | null;
  displayCurrency: string;
}

export interface SearchFacets {
  categories: CategoryFacet[];
  priceRange: PriceRangeFacet;
}

export interface ProductSearchPage extends CursorPage<ProductSearchResult> {
  /** First page only: a cursor page carries no aggregations and so no facets. */
  facets?: SearchFacets;
}

/** A relevance score is a float, not money: any non-negative decimal or exponent form. */
const isCursorScore = (value: string): boolean => /^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value));
/** A price sort value is the indexed `display_prices` string: NUMERIC(19,4) range, up to 4 decimals. */
const isCursorPrice = (value: string): boolean => /^\d{1,15}(\.\d{1,4})?$/.test(value);
/** A `created_at` sort value is epoch milliseconds. */
/** Up to the end of year 9999: anything larger is not a date Elasticsearch can have sorted on. */
const MAX_EPOCH_MILLIS = 253_402_300_799_999;
const isCursorEpochMillis = (value: string): boolean => /^\d{1,15}$/.test(value) && Number(value) <= MAX_EPOCH_MILLIS;

const CURSOR_KEY: Record<ProductSortBy, { key: string; schema: CursorSchema }> = {
  relevance: { key: 'score', schema: { score: isCursorScore } },
  priceAsc: { key: 'price', schema: { price: isCursorPrice } },
  priceDesc: { key: 'price', schema: { price: isCursorPrice } },
  newest: { key: 'createdAt', schema: { createdAt: isCursorEpochMillis } },
};

/**
 * A cursor is only valid for the query it was issued under (api-conventions, Pagination): the
 * keyword, every filter, the sort, and the currency whenever the currency decides the order or the
 * price bounds.
 */
export function cursorScope(params: Pick<ProductSearchParams, 'q' | 'category' | 'priceMin' | 'priceMax' | 'inStock' | 'sortBy' | 'currency'>): string {
  const sortBy = params.sortBy ?? 'relevance';
  const usesCurrency = sortBy === 'priceAsc' || sortBy === 'priceDesc' || params.priceMin !== undefined || params.priceMax !== undefined;
  const fingerprint = JSON.stringify([
    params.q?.trim() ?? '',
    params.category ?? null,
    params.priceMin ?? null,
    params.priceMax ?? null,
    params.inStock === true,
    usesCurrency ? params.currency : null,
  ]);
  return `${sortBy}:${createHash('sha256').update(fingerprint).digest('hex').slice(0, 16)}`;
}

/**
 * GET /search/products (api-design/search.md). Reads the `products` index only; the index is
 * written by Kafka consumers, never here. Prices in `_source` are decimal strings and stay strings
 * or `Money` until `toWire(scale)`: a JS number on a monetary field is a defect, so one is rejected.
 */
@Injectable()
export class ProductSearchService {
  private readonly logger = new Logger(ProductSearchService.name);

  constructor(
    @Inject(PRODUCT_SEARCH_CLIENT) private readonly client: IProductSearchClient,
    @Inject(PRICING_DISPLAY_RATE_READER) private readonly pricing: DisplayRateReader,
  ) {}

  async searchProducts(params: ProductSearchParams): Promise<ProductSearchPage> {
    // Validates the display currency before any search: an unsupported one is a 422 even with no hits.
    const rates = new Map<string, DisplayRate>([[params.currency, await this.pricing.getDisplayRate(params.currency, params.currency)]]);

    const sortBy = params.sortBy ?? 'relevance';
    const cursorKind = CURSOR_KEY[sortBy];
    const scope = cursorScope(params);
    const decoded = params.cursor === undefined ? undefined : decodeCursor(params.cursor, scope, cursorKind.schema).values;
    const searchAfter = decoded === undefined ? undefined : ([searchAfterValue(sortBy, decoded[cursorKind.key] as string), decoded['id'] as string] as const);

    const { hits, aggregations } = await this.client.search(
      buildProductSearchRequest({
        q: params.q,
        category: params.category,
        priceMin: params.priceMin,
        priceMax: params.priceMax,
        currency: params.currency,
        inStock: params.inStock,
        sortBy,
        limit: params.limit,
        searchAfter,
      }),
    );

    // Independent lookups, so they run together: each distinct native currency once, plus USD for the facet bounds.
    const withFacets = searchAfter === undefined;
    const needed = new Set<string>(hits.map((hit) => asString(hit._source['lowest_offer_currency_code'])));
    if (withFacets) {
      needed.add(BASE_PRICE_CURRENCY);
    }
    await Promise.all(
      [...needed]
        .filter((native) => !rates.has(native))
        .map(async (native) => {
          rates.set(native, await this.pricing.getDisplayRate(native, params.currency));
        }),
    );

    const rows = hits.map((hit) => {
      const rate = rates.get(asString(hit._source['lowest_offer_currency_code'])) as DisplayRate;
      return { result: toResult(hit, params.currency, rate, sortBy), cursorValue: cursorValueOf(hit, sortBy, params.currency) };
    });
    const page = buildCursorPage(rows, params.limit, (row): CursorValues => ({ id: row.result.productId, [cursorKind.key]: row.cursorValue }), scope);

    return {
      data: page.data.map((row) => row.result),
      meta: page.meta,
      ...(withFacets
        ? { facets: { categories: this.toCategoryFacets(aggregations), priceRange: toPriceRange(aggregations, params.currency, rates.get(BASE_PRICE_CURRENCY) as DisplayRate) } }
        : {}),
    };
  }

  /**
   * One entry per category the matching products are filed under directly (`category_id`): the
   * facets list leaf categories, while the `category` filter includes subcategories. The slug is the
   * last element of the path (ancestor-to-leaf; ADR-0005). The facet shape requires a slug, so a
   * bucket whose sampled path is empty or missing is skipped with a warning rather than invented.
   * The index holds no category name and this app reads no catalog table, so `name` repeats the slug.
   */
  private toCategoryFacets(aggregations: Record<string, unknown>): CategoryFacet[] {
    const categories = aggregations['categories'] as { by_category?: { buckets?: CategoryBucket[] } } | undefined;
    const facets: CategoryFacet[] = [];
    for (const bucket of categories?.by_category?.buckets ?? []) {
      const path = bucket.sample?.hits?.hits?.[0]?._source?.category_path;
      const slug = Array.isArray(path) ? (path[path.length - 1] as unknown) : undefined;
      if (typeof bucket.key === 'string' && typeof slug === 'string' && slug !== '' && typeof bucket.doc_count === 'number') {
        facets.push({ id: bucket.key, slug, name: slug, count: bucket.doc_count });
      } else {
        this.logger.warn({ message: 'category facet bucket skipped: no slug in category_path', context: { categoryId: typeof bucket.key === 'string' ? bucket.key : null } });
      }
    }
    return facets;
  }
}

/** Relevance and `created_at` cursors hold numbers; a price cursor holds the decimal string and goes back to Elasticsearch as one. */
function searchAfterValue(sortBy: ProductSortBy, value: string): number | string {
  return sortBy === 'priceAsc' || sortBy === 'priceDesc' ? value : Number(value);
}

function cursorValueOf(hit: ProductHit, sortBy: ProductSortBy, currency: string): string {
  if (sortBy === 'priceAsc' || sortBy === 'priceDesc') {
    // The same indexed value the sort used, read as the string it is stored as.
    return indexedPrice(hit, currency);
  }
  const value = hit.sort[0];
  if (typeof value !== 'number') {
    throw new TypeError('Elasticsearch returned a sort value that is not a number');
  }
  return String(value);
}

/** `display_prices[currency]` as the decimal string it is indexed as; anything else is an indexing bug, named as such. */
function indexedPrice(hit: ProductHit, currency: string): string {
  const prices = hit._source['display_prices'];
  const price = typeof prices === 'object' && prices !== null ? (prices as Record<string, unknown>)[currency] : undefined;
  if (typeof price !== 'string' || !/^\d+(\.\d+)?$/.test(price)) {
    throw new TypeError(`Indexed display_prices.${currency} is not a decimal string`);
  }
  return price;
}

function asString(value: unknown): string {
  if (typeof value !== 'string') {
    throw new TypeError('Indexed product document is missing a string field');
  }
  return value;
}

/** Monetary fields are written as decimal strings; a JSON number here is a producer bug. */
function asAmount(value: unknown): string {
  if (typeof value !== 'string') {
    throw new TypeError('Indexed monetary field is not a decimal string');
  }
  return value;
}

function toResult(hit: ProductHit, displayCurrency: string, rate: DisplayRate, sortBy: ProductSortBy): ProductSearchResult {
  const source = hit._source;
  const nativeCurrency = asString(source['lowest_offer_currency_code']);
  const amount = Money.of(asAmount(source['lowest_offer_amount']), nativeCurrency);
  const compareAtRaw = source['lowest_offer_compare_at_amount'];
  const sameCurrency = nativeCurrency === displayCurrency;
  // Converted once and rounded once with the display currency's scale (pricing.md, Display-currency Fields).
  const displayAmount = sameCurrency
    ? amount.toWire(rate.nativeScale)
    : rate.fxRate === null
      ? null
      : Money.of(amount.multiply(rate.fxRate).amount, displayCurrency).toWire(rate.displayScale);
  if (sortBy === 'priceAsc' || sortBy === 'priceDesc') {
    indexedPrice(hit, displayCurrency);
  }
  // A field sort has no relevance score: it is 0 there, not a guess.
  const scoreOf = sortBy === 'relevance' ? hit.sort[0] : 0;

  return {
    productId: asString(source['product_id']),
    title: asString(source['title']),
    brand: typeof source['brand'] === 'string' ? source['brand'] : '',
    categoryId: asString(source['category_id']),
    categoryPath: Array.isArray(source['category_path']) ? (source['category_path'] as string[]) : [],
    images: toImages(source['images']),
    lowestOffer: {
      offerId: asString(source['lowest_offer_id']),
      amount: amount.toWire(rate.nativeScale),
      currency: nativeCurrency,
      priceType: asString(source['lowest_offer_price_type']),
      compareAtAmount: compareAtRaw === undefined || compareAtRaw === null ? null : Money.of(asAmount(compareAtRaw), nativeCurrency).toWire(rate.nativeScale),
      displayAmount,
      displayCurrency,
      fxRate: rate.fxRate,
      fxAsOf: rate.fxAsOf,
      fxStale: rate.fxStale,
    },
    inStock: source['in_stock'] === true,
    score: typeof scoreOf === 'number' ? scoreOf : 0,
  };
}

function toImages(value: unknown): Array<{ storageKey: string }> {
  if (!Array.isArray(value)) {
    return [];
  }
  return (value as Array<{ storage_key?: unknown; position?: unknown }>)
    .filter((image) => typeof image.storage_key === 'string')
    .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))
    .map((image) => ({ storageKey: image.storage_key as string }));
}

interface CategoryBucket {
  key?: unknown;
  doc_count?: unknown;
  sample?: { hits?: { hits?: Array<{ _source?: { category_path?: unknown } }> } };
}

function statOf(aggregations: Record<string, unknown>, name: string, which: 'min' | 'max'): number | null {
  const agg = aggregations[name] as Record<string, { value?: unknown } | undefined> | undefined;
  const value = agg?.[which]?.value;
  return typeof value === 'number' ? value : null;
}

/**
 * Aggregation stats are display-only text. A lower bound rounds down and an upper bound rounds up
 * at the currency scale, so a slider built from them never excludes the cheapest or dearest product.
 */
function render(value: number | null, scale: number, bound: 'min' | 'max'): string | null {
  if (value === null) {
    return null;
  }
  const text = new Decimal(String(value)).toFixed(scale, bound === 'min' ? Decimal.ROUND_FLOOR : Decimal.ROUND_CEIL);
  return /^-0(\.0+)?$/.test(text) ? text.slice(1) : text;
}

function toPriceRange(aggregations: Record<string, unknown>, currency: string, baseRate: DisplayRate): PriceRangeFacet {
  const displayAgg = currency === BASE_PRICE_CURRENCY ? 'price_base' : 'price_display';
  return {
    min: render(statOf(aggregations, 'price_base', 'min'), baseRate.nativeScale, 'min'),
    max: render(statOf(aggregations, 'price_base', 'max'), baseRate.nativeScale, 'max'),
    currency: BASE_PRICE_CURRENCY,
    displayMin: render(statOf(aggregations, displayAgg, 'min'), baseRate.displayScale, 'min'),
    displayMax: render(statOf(aggregations, displayAgg, 'max'), baseRate.displayScale, 'max'),
    displayCurrency: currency,
  };
}
