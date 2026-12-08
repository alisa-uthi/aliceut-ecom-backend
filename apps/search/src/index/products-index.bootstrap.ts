import { diffMapping } from './mapping-diff';
import { PRODUCTS_INDEX, PRODUCTS_INDEX_DEFINITION, type ProductsIndexDefinition } from './products-index.mapping';

/** Advisory-lock key, hashed with `hashtext` like every other advisory-locked job. */
export const SEARCH_INDEX_BOOTSTRAP_LOCK_KEY = 'bootstrap-search-index';

/** The Elasticsearch calls the bootstrap needs. */
export interface IndexAdmin {
  /** The live mappings of `index`, or `undefined` when it does not exist. */
  getMappings(index: string): Promise<Record<string, unknown> | undefined>;
  /** Creates `index`. Resolves quietly when it already exists. */
  createIndex(index: string, definition: ProductsIndexDefinition): Promise<void>;
}

/** Runs `fn` while holding one cluster-wide lock, so two processes (the twelve consumers all start it) cannot race. */
export interface BootstrapLock {
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T>;
}

export type BootstrapOutcome = 'created' | 'verified';

/** The live `products` mapping differs from the one in code: a reindex, never an in-place edit. */
export class ProductsIndexMappingDriftError extends Error {
  constructor(readonly differences: readonly string[]) {
    super(`The "${PRODUCTS_INDEX}" index mapping differs from the expected one: ${differences.join('; ')}`);
    this.name = 'ProductsIndexMappingDriftError';
  }
}

/**
 * Creates the `products` index with its explicit mapping when absent and verifies it otherwise
 * (api-design/search.md, Bootstrap owner). Runs at start-up of every search consumer process, before its consumer
 * subscribes: a `doc_as_upsert` against a missing index would create it with a dynamic `float` price.
 * Idempotent. Elasticsearch cannot retype a field, so a mismatch fails start-up instead of editing.
 */
export class ProductsIndexBootstrap {
  constructor(
    private readonly admin: IndexAdmin,
    private readonly lock: BootstrapLock,
    private readonly definition: ProductsIndexDefinition = PRODUCTS_INDEX_DEFINITION,
  ) {}

  run(): Promise<BootstrapOutcome> {
    return this.lock.withLock(SEARCH_INDEX_BOOTSTRAP_LOCK_KEY, async () => {
      let outcome: BootstrapOutcome = 'verified';
      let live = await this.admin.getMappings(PRODUCTS_INDEX);
      if (live === undefined) {
        await this.admin.createIndex(PRODUCTS_INDEX, this.definition);
        live = await this.admin.getMappings(PRODUCTS_INDEX);
        outcome = 'created';
      }
      const differences = diffMapping(this.definition.mappings, live);
      if (differences.length > 0) {
        throw new ProductsIndexMappingDriftError(differences);
      }
      return outcome;
    });
  }
}
