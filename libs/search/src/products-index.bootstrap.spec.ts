import { diffMapping } from './mapping-diff';
import {
  ProductsIndexBootstrap,
  ProductsIndexMappingDriftError,
  SEARCH_INDEX_BOOTSTRAP_LOCK_KEY,
  type BootstrapLock,
  type IndexAdmin,
} from './products-index.bootstrap';
import { PRODUCTS_INDEX, PRODUCTS_INDEX_DEFINITION } from './products-index.mapping';

/** Elasticsearch echoes the mapping back with defaults it filled in; the fake adds one. */
function echoed(): Record<string, unknown> {
  const mappings = structuredClone(PRODUCTS_INDEX_DEFINITION.mappings) as { properties: Record<string, Record<string, unknown>> };
  mappings.properties['product_id'] = { type: 'keyword', ignore_above: 256 };
  return mappings;
}

class FakeAdmin implements IndexAdmin {
  created = 0;
  constructor(public live: Record<string, unknown> | undefined) {}
  getMappings(): Promise<Record<string, unknown> | undefined> {
    return Promise.resolve(this.live);
  }
  createIndex(): Promise<void> {
    this.created += 1;
    this.live = echoed();
    return Promise.resolve();
  }
}

class FakeLock implements BootstrapLock {
  keys: string[] = [];
  withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    this.keys.push(key);
    return fn();
  }
}

/** Collects every `type` under a mapping so the money rule can be asserted over the whole tree. */
function typesAt(node: unknown, path: string[] = []): Array<{ path: string; type: unknown }> {
  if (typeof node !== 'object' || node === null) {
    return [];
  }
  const record: Record<string, unknown> = { ...node };
  const entries = Object.entries(record);
  const own: Array<{ path: string; type: unknown }> = typeof record['type'] === 'string' ? [{ path: path.join('.'), type: record['type'] }] : [];
  return own.concat(entries.flatMap(([key, value]) => typesAt(value, [...path, key])));
}

describe('products index mapping (api-design/search.md, Index Mapping)', () => {
  const properties = (PRODUCTS_INDEX_DEFINITION.mappings as { properties: Record<string, unknown> }).properties;

  it('should reject unknown fields at write time', () => {
    expect(PRODUCTS_INDEX_DEFINITION.mappings['dynamic']).toBe('strict');
  });

  it('should never type a monetary field float or double', () => {
    const types = typesAt(properties).map((entry) => entry.type);

    expect(types).not.toContain('float');
    expect(types).not.toContain('double');
  });

  it.each([
    'lowest_offer_amount',
    'lowest_offer_compare_at_amount',
    'display_prices.USD',
    'display_prices.THB',
    'display_prices.JPY',
    'display_prices.SGD',
    'offers.amount',
    'offers.compare_at_amount',
    'offers.display_prices.SGD',
  ])('should hold %s as scaled_float with factor 10000', (field) => {
    const found = typesAt(properties).find((entry) => entry.path.replace(/\.properties/g, '') === field);

    expect(found?.type).toBe('scaled_float');
  });

  it('should carry no rating or review field (BRD 3.2)', () => {
    expect(JSON.stringify(properties)).not.toMatch(/rating|review/);
  });

  it('should not index images or variant attributes', () => {
    expect(properties['images']).toEqual({ type: 'object', enabled: false });
  });

  it('should hold offers and variants as nested', () => {
    expect((properties['offers'] as { type: string }).type).toBe('nested');
    expect((properties['variants'] as { type: string }).type).toBe('nested');
  });

  it('should hold category_path as keyword, slugs ancestor to leaf (ADR-0005)', () => {
    expect(properties['category_path']).toEqual({ type: 'keyword' });
  });
});

describe('ProductsIndexBootstrap', () => {
  it('should create the index when absent, under the bootstrap lock', async () => {
    const admin = new FakeAdmin(undefined);
    const lock = new FakeLock();

    const outcome = await new ProductsIndexBootstrap(admin, lock).run();

    expect({ outcome, created: admin.created, keys: lock.keys }).toEqual({ outcome: 'created', created: 1, keys: [SEARCH_INDEX_BOOTSTRAP_LOCK_KEY] });
  });

  it('should only verify when the index already matches, ignoring defaults Elasticsearch added', async () => {
    const admin = new FakeAdmin(echoed());

    const outcome = await new ProductsIndexBootstrap(admin, new FakeLock()).run();

    expect({ outcome, created: admin.created }).toEqual({ outcome: 'verified', created: 0 });
  });

  it('should be idempotent across two runs', async () => {
    const admin = new FakeAdmin(undefined);
    const bootstrap = new ProductsIndexBootstrap(admin, new FakeLock());

    await bootstrap.run();
    const second = await bootstrap.run();

    expect({ second, created: admin.created }).toEqual({ second: 'verified', created: 1 });
  });

  it('should fail start-up when a live field has a different type', async () => {
    const live = echoed() as { properties: Record<string, unknown> };
    live.properties['lowest_offer_amount'] = { type: 'float' };

    await expect(new ProductsIndexBootstrap(new FakeAdmin(live), new FakeLock()).run()).rejects.toThrow(ProductsIndexMappingDriftError);
  });

  it('should fail start-up when Elasticsearch typed an unexpected field itself', async () => {
    const live = echoed() as { properties: Record<string, unknown> };
    live.properties['rating'] = { type: 'float' };

    await expect(new ProductsIndexBootstrap(new FakeAdmin(live), new FakeLock()).run()).rejects.toThrow(/rating: unexpected field/);
  });

  it('should fail start-up when an expected field is missing', async () => {
    const live = echoed() as { properties: Record<string, unknown> };
    delete live.properties['offers'];

    await expect(new ProductsIndexBootstrap(new FakeAdmin(live), new FakeLock()).run()).rejects.toThrow(/offers: missing/);
  });
});

describe('diffMapping', () => {
  it('should report nothing for identical mappings', () => {
    expect(diffMapping(PRODUCTS_INDEX_DEFINITION.mappings, PRODUCTS_INDEX_DEFINITION.mappings)).toEqual([]);
  });

  it('should name the path of a scalar mismatch', () => {
    expect(diffMapping({ a: { type: 'keyword' } }, { a: { type: 'text' } })).toEqual(['mappings.a.type: expected "keyword", found "text"']);
  });

  it('should report a live mapping that is not an object', () => {
    expect(diffMapping({ dynamic: 'strict' }, undefined)).toHaveLength(1);
  });
});

describe('PRODUCTS_INDEX', () => {
  it('should be the name the spec uses', () => {
    expect(PRODUCTS_INDEX).toBe('products');
  });
});
