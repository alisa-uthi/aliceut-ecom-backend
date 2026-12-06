// Public API of the search module. Export only what other modules may use.
export { PRODUCTS_INDEX, PRODUCTS_INDEX_DEFINITION, type ProductsIndexDefinition } from './src/products-index.mapping';
export {
  ProductsIndexBootstrap,
  ProductsIndexMappingDriftError,
  SEARCH_INDEX_BOOTSTRAP_LOCK_KEY,
  type BootstrapLock,
  type BootstrapOutcome,
  type IndexAdmin,
} from './src/products-index.bootstrap';
export { HttpIndexAdmin } from './src/elasticsearch-index-admin';
export { SearchModule } from './src/search.module';
