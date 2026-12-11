/** Name of the product read model (api-design/search.md, Index Mapping). */
export const PRODUCTS_INDEX = 'products';

export interface ProductsIndexDefinition {
  settings: { number_of_shards: number; number_of_replicas: number };
  mappings: Record<string, unknown>;
}
