/** The Elasticsearch body of GET /search/products; built by `buildProductSearchRequest` in apps/search. */
export interface ProductSearchRequest {
  query: Record<string, unknown>;
  /** The user's filters, applied after the aggregations so a facet can ignore its own filter. */
  post_filter?: Record<string, unknown>;
  sort: Array<Record<string, unknown>>;
  search_after?: Array<number | string>;
  size: number;
  track_total_hits: false;
  _source: readonly string[];
  aggs?: Record<string, unknown>;
}

export interface ProductHit {
  _source: Record<string, unknown>;
  /** The sort values of the request, the tuple `search_after` continues from. */
  sort: unknown[];
}

export interface ProductSearchResponse {
  hits: ProductHit[];
  /** Raw Elasticsearch `aggregations`; empty when the request asked for none. */
  aggregations: Record<string, unknown>;
}

/** Port: the one read the search service makes. */
export interface IProductSearchClient {
  search(request: ProductSearchRequest): Promise<ProductSearchResponse>;
}

export const PRODUCT_SEARCH_CLIENT = Symbol('IProductSearchClient');
