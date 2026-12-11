import type { ProductsIndexDefinition } from '@lib/contracts';

import { HttpIndexAdmin, type FetchLike } from './elasticsearch-index-admin';

const PRODUCTS_INDEX_DEFINITION: ProductsIndexDefinition = {
  settings: { number_of_shards: 1, number_of_replicas: 0 },
  mappings: { dynamic: 'strict', properties: { product_id: { type: 'keyword' } } },
};

function respond(status: number, body: unknown): { calls: Array<{ url: string; method: string; body?: string }>; fetchFn: FetchLike } {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const fetchFn: FetchLike = (url, init) => {
    calls.push({ url, method: init.method, ...(init.body === undefined ? {} : { body: init.body }) });
    return Promise.resolve({ status, ok: status >= 200 && status < 300, text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)) });
  };
  return { calls, fetchFn };
}

describe('HttpIndexAdmin', () => {
  it('should return undefined for a missing index', async () => {
    const { fetchFn } = respond(404, { error: 'index_not_found_exception' });

    await expect(new HttpIndexAdmin('http://es:9200', 1000, fetchFn).getMappings('products')).resolves.toBeUndefined();
  });

  it('should unwrap the mappings of the named index and tolerate a trailing slash on the node', async () => {
    const { fetchFn, calls } = respond(200, { products: { mappings: { dynamic: 'strict' } } });

    const mappings = await new HttpIndexAdmin('http://es:9200/', 1000, fetchFn).getMappings('products');

    expect({ mappings, url: calls[0]?.url }).toEqual({ mappings: { dynamic: 'strict' }, url: 'http://es:9200/products/_mapping' });
  });

  it('should throw on any other failure', async () => {
    const { fetchFn } = respond(503, 'unavailable');

    await expect(new HttpIndexAdmin('http://es:9200', 1000, fetchFn).getMappings('products')).rejects.toThrow('HTTP 503');
  });

  it('should PUT the settings and mappings as JSON', async () => {
    const { fetchFn, calls } = respond(200, { acknowledged: true });

    await new HttpIndexAdmin('http://es:9200', 1000, fetchFn).createIndex('products', PRODUCTS_INDEX_DEFINITION);

    expect({ method: calls[0]?.method, body: calls[0]?.body }).toEqual({ method: 'PUT', body: JSON.stringify(PRODUCTS_INDEX_DEFINITION) });
  });

  it('should treat resource_already_exists_exception as lost race, not failure', async () => {
    const { fetchFn } = respond(400, { error: { type: 'resource_already_exists_exception' } });

    await expect(new HttpIndexAdmin('http://es:9200', 1000, fetchFn).createIndex('products', PRODUCTS_INDEX_DEFINITION)).resolves.toBeUndefined();
  });

  it('should throw when creation fails for another reason', async () => {
    const { fetchFn } = respond(400, { error: { type: 'illegal_argument_exception' } });

    await expect(new HttpIndexAdmin('http://es:9200', 1000, fetchFn).createIndex('products', PRODUCTS_INDEX_DEFINITION)).rejects.toThrow('HTTP 400');
  });
});
