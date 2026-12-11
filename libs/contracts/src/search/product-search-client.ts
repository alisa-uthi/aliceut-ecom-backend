/** The Elasticsearch body of GET /search/products; built by `buildProductSearchRequest` in apps/search. */
export interface ProductSearchRequest {
  query: Record<string, unknown>;
  sort: Array<Record<string, unknown>>;
  search_after?: Array<number | string>;
  size: number;
  track_total_hits: false;
  _source: readonly string[];
}

export interface ProductHit {
  _source: Record<string, unknown>;
  /** `[_score, product_id]`, the tuple `search_after` continues from. */
  sort: unknown[];
}

/** Port: the one read the search service makes. */
export interface IProductSearchClient {
  search(request: ProductSearchRequest): Promise<ProductHit[]>;
}

export const PRODUCT_SEARCH_CLIENT = Symbol('IProductSearchClient');
