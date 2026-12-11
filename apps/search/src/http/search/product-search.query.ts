import type { ProductSearchRequest } from '@lib/contracts';

/** Fields of the `products` document the response is built from; everything else stays in Elasticsearch. */
export const PRODUCT_SOURCE_FIELDS = [
  'product_id',
  'title',
  'brand',
  'category_id',
  'category_path',
  'images',
  'in_stock',
  'lowest_offer_id',
  'lowest_offer_amount',
  'lowest_offer_currency_code',
  'lowest_offer_price_type',
  'lowest_offer_compare_at_amount',
] as const;

/** `sortBy` of GET /search/products (api-design/search.md). */
export const PRODUCT_SORTS = ['relevance', 'priceAsc', 'priceDesc', 'newest'] as const;
export type ProductSortBy = (typeof PRODUCT_SORTS)[number];

/** The USD key of `display_prices` is every price's common base (pricing.md); `priceRange.min`/`max` read it. */
export const BASE_PRICE_CURRENCY = 'USD';

/** Largest number of category buckets a facet returns. */
export const CATEGORY_FACET_SIZE = 50;

export interface ProductSearchInput {
  q: string | undefined;
  /** Category slug, matched against `category_path` (ADR-0005). */
  category?: string | undefined;
  /** Decimal strings, in `currency`. Never parsed to a JS number. */
  priceMin?: string | undefined;
  priceMax?: string | undefined;
  /** Currency of the price filter and the price sorts: the key of `display_prices` that is read. */
  currency?: string | undefined;
  inStock?: boolean | undefined;
  sortBy?: ProductSortBy | undefined;
  limit: number;
  /** Decoded `search_after` tuple `[sort value, product_id]`, or undefined for the first page. */
  searchAfter: readonly [number | string, string] | undefined;
}

type Clause = Record<string, unknown>;

/** `display_prices.<CCC>`. The currency is shape-checked upstream (`^[A-Z]{3}$`); it is re-checked here because it names a field. */
export function priceField(currency: string): string {
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new TypeError('Invalid currency code for a price field');
  }
  return `display_prices.${currency}`;
}

function categoryClause(input: ProductSearchInput): Clause[] {
  return input.category === undefined ? [] : [{ term: { category_path: input.category } }];
}

function inStockClause(input: ProductSearchInput): Clause[] {
  // `in_stock` is the rollup over indexable offers (ADR-0036): true when any ACTIVE offer of an active seller has stock.
  return input.inStock === true ? [{ term: { in_stock: true } }] : [];
}

function priceClause(input: ProductSearchInput): Clause[] {
  if (input.priceMin === undefined && input.priceMax === undefined) {
    return [];
  }
  const range: Record<string, string> = {};
  if (input.priceMin !== undefined) {
    range['gte'] = input.priceMin;
  }
  if (input.priceMax !== undefined) {
    range['lte'] = input.priceMax;
  }
  return [{ range: { [priceField(input.currency ?? BASE_PRICE_CURRENCY)]: range } }];
}

function sortOf(input: ProductSearchInput): Array<Record<string, unknown>> {
  const sortBy = input.sortBy ?? 'relevance';
  // product_id is a keyword with doc_values and unique per document: the key stays unique, so
  // search_after can neither skip nor repeat one (ADR-0010). Never `_id`.
  const tiebreak = { product_id: { order: 'asc' } };
  switch (sortBy) {
    case 'priceAsc':
    case 'priceDesc':
      return [{ [priceField(input.currency ?? BASE_PRICE_CURRENCY)]: { order: sortBy === 'priceAsc' ? 'asc' : 'desc' } }, tiebreak];
    case 'newest':
      return [{ created_at: { order: 'desc' } }, tiebreak];
    case 'relevance':
      return [{ _score: { order: 'desc' } }, tiebreak];
  }
}

/**
 * The Elasticsearch body of GET /search/products (api-design/search.md, Sequence).
 *
 * Eligibility is a filter, never a score: an ACTIVE product with at least one ACTIVE offer from a
 * seller who is still active. A suspended seller's and a flagged offer's entry are absent from
 * `offers` or carry `seller_active = false` / a non-ACTIVE status, so a product holding only those
 * matches nothing.
 *
 * Filters combine with AND. On the first page they sit in `post_filter`, not in `query`, so each facet
 * can ignore its own filter: the category counts keep every sibling category visible while one is
 * selected, and the price range keeps its bounds while a price band is applied. The facets still obey
 * the other filters. Cursor pages carry no aggregations, so there the filters move into `query`.
 *
 * inStock and the price filter and sorts act on the product-level lowest-offer rollup (ADR-0036).
 *
 * A price sort reads `display_prices[currency]`, so it only lists products that have a price in that
 * currency: the exists clause (hits only, never in a facet) keeps a missing price out of the cursor.
 */
export function buildProductSearchRequest(input: ProductSearchInput): ProductSearchRequest {
  const sortBy = input.sortBy ?? 'relevance';
  const currency = input.currency ?? BASE_PRICE_CURRENCY;
  const filter: Clause[] = [
    { term: { status: 'ACTIVE' } },
    { exists: { field: 'lowest_offer_id' } },
    {
      nested: {
        path: 'offers',
        query: { bool: { filter: [{ term: { 'offers.seller_active': true } }, { term: { 'offers.status': 'ACTIVE' } }] } },
      },
    },
  ];
  const keyword = input.q?.trim();
  const must =
    keyword === undefined || keyword === ''
      ? []
      : [{ multi_match: { query: keyword, fields: ['title^3', 'brand^2', 'description'], fuzziness: 'AUTO' } }];

  // The exists clause shapes the hits only; it is never part of a facet's scope, so facets are identical across sortBy.
  const hitsOnly: Clause[] = sortBy === 'priceAsc' || sortBy === 'priceDesc' ? [{ exists: { field: priceField(currency) } }] : [];
  const userFilters = [...categoryClause(input), ...priceClause(input), ...inStockClause(input)];
  const firstPage = input.searchAfter === undefined;
  // Facets are computed on the first page only. A later page has no aggregations, so there is no
  // facet to keep unfiltered and the filters go straight into the query.
  const postFilter = firstPage ? [...userFilters, ...hitsOnly] : [];
  if (!firstPage) {
    filter.push(...userFilters, ...hitsOnly);
  }

  const priceStats = (field: string): Clause => ({ min: { min: { field } }, max: { max: { field } } });
  const aggs: Record<string, unknown> = {
    categories: {
      filter: { bool: { filter: [...priceClause(input), ...inStockClause(input)] } },
      aggs: {
        by_category: {
          terms: { field: 'category_id', size: CATEGORY_FACET_SIZE },
          aggs: { sample: { top_hits: { size: 1, _source: ['category_path'] } } },
        },
      },
    },
    price_base: { filter: { bool: { filter: [...categoryClause(input), ...inStockClause(input)] } }, aggs: priceStats(priceField(BASE_PRICE_CURRENCY)) },
  };
  if (currency !== BASE_PRICE_CURRENCY) {
    aggs['price_display'] = { filter: { bool: { filter: [...categoryClause(input), ...inStockClause(input)] } }, aggs: priceStats(priceField(currency)) };
  }

  return {
    query: { bool: { filter, must } },
    ...(postFilter.length === 0 ? {} : { post_filter: { bool: { filter: postFilter } } }),
    sort: sortOf(input),
    ...(input.searchAfter === undefined ? {} : { search_after: [...input.searchAfter] }),
    // One more than the page: the extra hit only decides `hasMore`.
    size: input.limit + 1,
    track_total_hits: false,
    ...(firstPage ? { aggs } : {}),
    // A price sort continues from the price string in `_source`, not from the double Elasticsearch returns as the sort value.
    _source: sortBy === 'priceAsc' || sortBy === 'priceDesc' ? [...PRODUCT_SOURCE_FIELDS, priceField(currency)] : PRODUCT_SOURCE_FIELDS,
  };
}

export type { ProductSearchRequest };
