import { createHash } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';

import { PRICING_DISPLAY_RATE_READER, type DisplayRate, type DisplayRateReader } from '@lib/contracts';
import {
  buildCursorPage,
  decodeCursor,
  Money,
  type CursorPage,
  type CursorSchema,
  type CursorValues,
} from '@lib/shared';

import { PRODUCT_SEARCH_CLIENT, type IProductSearchClient, type ProductHit } from './product-search.client';
import { buildProductSearchRequest } from './product-search.query';

export interface ProductSearchParams {
  q: string | undefined;
  /** The buyer's display currency. */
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

/** A relevance score is a float, not money: any non-negative decimal or exponent form. */
const isCursorScore = (value: string): boolean => /^\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value);

const CURSOR_SCHEMA: CursorSchema = { score: isCursorScore };

/** A cursor is only valid for the query it was issued under (api-conventions, Pagination). */
export function cursorScope(q: string | undefined): string {
  return `relevance:${createHash('sha256').update(q?.trim() ?? '').digest('hex').slice(0, 16)}`;
}

/**
 * GET /search/products (api-design/search.md). Reads the `products` index only; the index is
 * written by Kafka consumers, never here. Prices in `_source` are decimal strings and stay strings
 * or `Money` until `toWire(scale)`: a JS number on a monetary field is a defect, so one is rejected.
 */
@Injectable()
export class ProductSearchService {
  constructor(
    @Inject(PRODUCT_SEARCH_CLIENT) private readonly client: IProductSearchClient,
    @Inject(PRICING_DISPLAY_RATE_READER) private readonly pricing: DisplayRateReader,
  ) {}

  async searchProducts(params: ProductSearchParams): Promise<CursorPage<ProductSearchResult>> {
    // Validates the display currency before any search: an unsupported one is a 422 even with no hits.
    const rates = new Map<string, DisplayRate>([[params.currency, await this.pricing.getDisplayRate(params.currency, params.currency)]]);

    const scope = cursorScope(params.q);
    const decoded = params.cursor === undefined ? undefined : decodeCursor(params.cursor, scope, CURSOR_SCHEMA).values;
    const hits = await this.client.search(
      buildProductSearchRequest({
        q: params.q,
        limit: params.limit,
        searchAfter: decoded === undefined ? undefined : [Number(decoded['score']), decoded['id'] as string],
      }),
    );

    const rows: ProductSearchResult[] = [];
    for (const hit of hits) {
      const native = asString(hit._source['lowest_offer_currency_code']);
      let rate = rates.get(native);
      if (rate === undefined) {
        rate = await this.pricing.getDisplayRate(native, params.currency);
        rates.set(native, rate);
      }
      rows.push(toResult(hit, params.currency, rate));
    }
    return buildCursorPage(rows, params.limit, cursorOf, scope);
  }
}

function cursorOf(row: ProductSearchResult): CursorValues {
  return { id: row.productId, score: String(row.score) };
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

function toResult(hit: ProductHit, displayCurrency: string, rate: DisplayRate): ProductSearchResult {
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
    score: typeof hit.sort[0] === 'number' ? hit.sort[0] : 0,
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
