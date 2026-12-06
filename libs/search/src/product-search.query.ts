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

export interface ProductSearchInput {
  q: string | undefined;
  limit: number;
  /** Decoded `search_after` tuple `[score, product_id]`, or undefined for the first page. */
  searchAfter: readonly [number, string] | undefined;
}

export interface ProductSearchRequest {
  query: Record<string, unknown>;
  sort: Array<Record<string, unknown>>;
  search_after?: Array<number | string>;
  size: number;
  track_total_hits: false;
  _source: readonly string[];
}

/**
 * The Elasticsearch body of GET /search/products (api-design/search.md, Sequence).
 *
 * Eligibility is a filter, never a score: an ACTIVE product with at least one ACTIVE offer from a
 * seller who is still active. A suspended seller's and a flagged offer's entry are absent from
 * `offers` or carry `seller_active = false` / a non-ACTIVE status, so a product holding only those
 * matches nothing. Sort is `(_score, product_id)`: `product_id` is a keyword with doc_values and is
 * unique per document, so `search_after` can neither skip nor repeat one (ADR-0010).
 */
export function buildProductSearchRequest(input: ProductSearchInput): ProductSearchRequest {
  const filter: Array<Record<string, unknown>> = [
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

  return {
    query: { bool: { filter, must } },
    sort: [{ _score: { order: 'desc' } }, { product_id: { order: 'asc' } }],
    ...(input.searchAfter === undefined ? {} : { search_after: [...input.searchAfter] }),
    // One more than the page: the extra hit only decides `hasMore`.
    size: input.limit + 1,
    track_total_hits: false,
    _source: PRODUCT_SOURCE_FIELDS,
  };
}
