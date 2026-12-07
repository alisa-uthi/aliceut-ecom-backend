// Public API of the search module. Export only what other modules may use.
export { PRODUCTS_INDEX, PRODUCTS_INDEX_DEFINITION, type ProductsIndexDefinition } from './src/products-index/products-index.mapping';
export {
  ProductsIndexBootstrap,
  ProductsIndexMappingDriftError,
  SEARCH_INDEX_BOOTSTRAP_LOCK_KEY,
  type BootstrapLock,
  type BootstrapOutcome,
  type IndexAdmin,
} from './src/products-index/products-index.bootstrap';
export { HttpIndexAdmin } from './src/products-index/elasticsearch-index-admin';
export { SearchModule } from './src/search.module';
export type { ProductIndexWriter, ProductDocument, OfferEntry, FxRate } from './src/indexing/writer/product-index-writer';
export { HttpProductIndexWriter } from './src/indexing/writer/http-product-index-writer';
export { SEARCH_CONSUMER_GROUPS, type SearchConsumerGroup } from './src/indexing/search-consumer-groups';
export { SearchIndexingError } from './src/indexing/writer/search-indexing.error';
