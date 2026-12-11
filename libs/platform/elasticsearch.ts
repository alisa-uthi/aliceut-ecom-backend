// Elasticsearch adapters entry point (`@lib/platform/elasticsearch`): the HTTP clients of the search domain's index admin,
// product index writer and product search. Kept off the main barrel so apps that never talk to Elasticsearch do not load them.
export { HttpProductIndexWriter } from './src/outbound/elasticsearch/http-product-index-writer';
export type { HttpProductIndexWriterOptions } from './src/outbound/elasticsearch/http-product-index-writer';
export { HttpIndexAdmin } from './src/outbound/elasticsearch/elasticsearch-index-admin';
export type { FetchLike } from './src/outbound/elasticsearch/elasticsearch-index-admin';
export { HttpProductSearchClient, SEARCH_CLIENT_OPTIONS, SEARCH_FETCH, searchClientOptions } from './src/outbound/elasticsearch/product-search.client';
export type { SearchClientOptions, SearchFetch } from './src/outbound/elasticsearch/product-search.client';
