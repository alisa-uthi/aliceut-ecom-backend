import type { ProductSearchRequest } from '@lib/contracts';
import { ServiceUnavailableError } from '@lib/shared';

import { HttpProductSearchClient, type SearchFetch } from './product-search.client';

const request = { query: { match_all: {} }, size: 1 } as unknown as ProductSearchRequest;
const reply = (status: number, text: string): SearchFetch => () => Promise.resolve({ ok: status < 300, status, text: () => Promise.resolve(text) });
const client = (fetchFn: SearchFetch): HttpProductSearchClient => new HttpProductSearchClient({ node: 'http://es:9200/', timeoutMs: 100 }, fetchFn);

describe('HttpProductSearchClient', () => {
  it('should return the hits and aggregations of a 2xx answer', async () => {
    const body = JSON.stringify({ hits: { hits: [{ _source: { a: 1 }, sort: [1] }] }, aggregations: { categories: { doc_count: 1 } } });

    await expect(client(reply(200, body)).search(request)).resolves.toEqual({
      hits: [{ _source: { a: 1 }, sort: [1] }],
      aggregations: { categories: { doc_count: 1 } },
    });
  });

  it('should return no hits and no aggregations for a 2xx answer without them', async () => {
    await expect(client(reply(200, '{}')).search(request)).resolves.toEqual({ hits: [], aggregations: {} });
  });

  it.each([
    ['a malformed 2xx body (an HTML page from a proxy)', reply(200, '<html>502</html>')],
    ['a truncated 2xx body', reply(200, '{"hits":{"hits":[')],
    ['a non-2xx answer', reply(500, '{"error":"x"}')],
    ['a network failure', () => Promise.reject(new TypeError('fetch failed'))],
  ])('should answer %s with the generic 503, never a 500', async (_name, fetchFn) => {
    await expect(client(fetchFn).search(request)).rejects.toThrow(ServiceUnavailableError);
    await expect(client(fetchFn).search(request)).rejects.toThrow('Search is temporarily unavailable');
  });
});
