import { Logger } from '@nestjs/common';

import type { DisplayRate, IProductSearchClient, ProductHit } from '@lib/contracts';
import { InvalidCursorError, ServiceUnavailableError, encodeCursor } from '@lib/shared';

import { HttpProductSearchClient, type SearchFetch } from './product-search.client';
import type { ProductSearchRequest } from './product-search.query';
import { ProductSearchService, cursorScope } from './product-search.service';

const id = (n: number): string => `019b0000-0000-7000-8000-${String(n).padStart(12, '0')}`;

function hit(n: number, over: Record<string, unknown> = {}, score = 2 - n / 100): ProductHit {
  return {
    sort: [score, id(n)],
    _source: {
      product_id: id(n),
      title: `Product ${String(n)}`,
      brand: 'Sony',
      category_id: id(900),
      category_path: ['electronics', 'cameras'],
      images: [
        { storage_key: 'b.jpg', position: 2 },
        { storage_key: 'a.jpg', position: 1 },
      ],
      in_stock: true,
      lowest_offer_id: id(500 + n),
      lowest_offer_amount: '99.99',
      lowest_offer_currency_code: 'USD',
      lowest_offer_price_type: 'LIST',
      ...over,
    },
  };
}

const SAME: DisplayRate = { nativeScale: 2, displayScale: 2, fxRate: null, fxAsOf: null, fxStale: false };
const AS_OF = new Date('2026-12-06T00:00:00.000Z');

function setup(hits: ProductHit[], rates: Record<string, DisplayRate> = {}, aggregations: Record<string, unknown> = {}) {
  const requests: ProductSearchRequest[] = [];
  const client: IProductSearchClient = {
    search: (request) => {
      requests.push(request);
      return Promise.resolve({ hits, aggregations });
    },
  };
  const getDisplayRate = jest.fn((native: string, display: string) => {
    const rate = rates[`${native}>${display}`] ?? (native === display ? SAME : undefined);
    return rate === undefined ? Promise.reject(new Error(`no rate ${native}>${display}`)) : Promise.resolve(rate);
  });
  const service = new ProductSearchService(client, { getDisplayRate, getDisplayRates: jest.fn(() => Promise.reject(new Error('not used by this service'))) });
  return { service, requests, getDisplayRate };
}

const params = (over: Partial<Parameters<ProductSearchService['searchProducts']>[0]> = {}) => ({ q: 'camera', currency: 'USD', limit: 2, cursor: undefined, ...over });

describe('ProductSearchService', () => {
  it('should shape a hit as the contract response, images in position order', async () => {
    const { service } = setup([hit(1)]);

    const { data } = await service.searchProducts(params());

    expect(data[0]).toEqual({
      productId: id(1),
      title: 'Product 1',
      brand: 'Sony',
      categoryId: id(900),
      categoryPath: ['electronics', 'cameras'],
      images: [{ storageKey: 'a.jpg' }, { storageKey: 'b.jpg' }],
      lowestOffer: {
        offerId: id(501),
        amount: '99.99',
        currency: 'USD',
        priceType: 'LIST',
        compareAtAmount: null,
        displayAmount: '99.99',
        displayCurrency: 'USD',
        fxRate: null,
        fxAsOf: null,
        fxStale: false,
      },
      inStock: true,
      score: 1.99,
    });
  });

  it('should drop the extra hit, report hasMore and issue a cursor from the last returned hit', async () => {
    const { service } = setup([hit(1), hit(2), hit(3)]);

    const page = await service.searchProducts(params({ limit: 2 }));

    expect({ ids: page.data.map((r) => r.productId), hasMore: page.meta.hasMore, hasCursor: page.meta.nextCursor !== null }).toEqual({
      ids: [id(1), id(2)],
      hasMore: true,
      hasCursor: true,
    });
  });

  it('should return no cursor on the last page', async () => {
    const { service } = setup([hit(1)]);

    const page = await service.searchProducts(params({ limit: 2 }));

    expect(page.meta).toEqual({ nextCursor: null, hasMore: false });
  });

  it('should continue from the cursor with the same score and product_id tuple', async () => {
    const first = setup([hit(1), hit(2), hit(3)]);
    const { meta } = await first.service.searchProducts(params({ limit: 2 }));
    const second = setup([hit(3)]);

    await second.service.searchProducts(params({ limit: 2, cursor: meta.nextCursor as string }));

    expect(second.requests[0]?.search_after).toEqual([1.98, id(2)]);
  });

  it('should reject a cursor issued under a different query', async () => {
    const first = setup([hit(1), hit(2), hit(3)]);
    const { meta } = await first.service.searchProducts(params({ q: 'camera', limit: 2 }));

    await expect(setup([]).service.searchProducts(params({ q: 'lens', cursor: meta.nextCursor as string }))).rejects.toThrow(InvalidCursorError);
  });

  it.each(['not-a-cursor', '!!!', Buffer.from('{"id":"x"}').toString('base64url')])('should reject the malformed cursor %p', async (cursor) => {
    await expect(setup([]).service.searchProducts(params({ cursor }))).rejects.toThrow(InvalidCursorError);
  });

  it('should treat q that differs only in surrounding whitespace as the same query', () => {
    expect(cursorScope({ q: ' camera ', currency: 'USD' })).toBe(cursorScope({ q: 'camera', currency: 'USD' }));
  });

  it('should convert to the display currency once, rounded with the display scale', async () => {
    const thb: DisplayRate = { nativeScale: 2, displayScale: 2, fxRate: '34.40000000', fxAsOf: AS_OF, fxStale: false };
    const { service } = setup([hit(1)], { 'USD>THB': thb });

    const { data } = await service.searchProducts(params({ currency: 'THB' }));

    expect(data[0]?.lowestOffer).toMatchObject({ amount: '99.99', currency: 'USD', displayAmount: '3439.66', displayCurrency: 'THB', fxRate: '34.40000000', fxAsOf: AS_OF, fxStale: false });
  });

  it('should render a zero-scale display currency without decimals', async () => {
    const jpy: DisplayRate = { nativeScale: 2, displayScale: 0, fxRate: '150.00000000', fxAsOf: AS_OF, fxStale: false };
    const { service } = setup([hit(1, { lowest_offer_amount: '10.00' })], { 'USD>JPY': jpy });

    const { data } = await service.searchProducts(params({ currency: 'JPY' }));

    expect(data[0]?.lowestOffer.displayAmount).toBe('1500');
  });

  it('should give a null displayAmount, and a null fxStale, when no rate exists for the pair', async () => {
    const none: DisplayRate = { nativeScale: 2, displayScale: 2, fxRate: null, fxAsOf: null, fxStale: null };
    const { service } = setup([hit(1)], { 'USD>THB': none });

    const { data } = await service.searchProducts(params({ currency: 'THB' }));

    expect(data[0]?.lowestOffer).toMatchObject({ displayAmount: null, displayCurrency: 'THB', fxRate: null, fxAsOf: null, fxStale: null });
  });

  it('should keep the stale flag a stale rate carries and still convert', async () => {
    const stale: DisplayRate = { nativeScale: 2, displayScale: 2, fxRate: '2.00000000', fxAsOf: AS_OF, fxStale: true };
    const { service } = setup([hit(1, { lowest_offer_amount: '10.00' })], { 'USD>SGD': stale });

    const { data } = await service.searchProducts(params({ currency: 'SGD' }));

    expect(data[0]?.lowestOffer).toMatchObject({ displayAmount: '20.00', fxStale: true });
  });

  it('should look each currency pair up once per request, not once per hit', async () => {
    const { service, getDisplayRate } = setup([hit(1), hit(2), hit(3)]);

    await service.searchProducts(params({ limit: 3 }));

    expect(getDisplayRate).toHaveBeenCalledTimes(1);
  });

  it('should read the native scale for a JPY offer so its amount has no decimals', async () => {
    const jpyToUsd: DisplayRate = { nativeScale: 0, displayScale: 2, fxRate: '0.00670000', fxAsOf: AS_OF, fxStale: false };
    const { service } = setup([hit(1, { lowest_offer_amount: '1500', lowest_offer_currency_code: 'JPY' })], { 'JPY>USD': jpyToUsd });

    const { data } = await service.searchProducts(params({ currency: 'USD' }));

    expect(data[0]?.lowestOffer).toMatchObject({ amount: '1500', currency: 'JPY', displayAmount: '10.05' });
  });

  it('should render compareAtAmount at the native scale when the offer is on sale', async () => {
    const { service } = setup([hit(1, { lowest_offer_price_type: 'SALE', lowest_offer_amount: '79.9', lowest_offer_compare_at_amount: '119.99' })]);

    const { data } = await service.searchProducts(params());

    expect(data[0]?.lowestOffer).toMatchObject({ priceType: 'SALE', amount: '79.90', compareAtAmount: '119.99' });
  });

  it('should refuse a JSON number on a monetary field rather than render a float', async () => {
    const { service } = setup([hit(1, { lowest_offer_amount: 99.99 })]);

    await expect(service.searchProducts(params())).rejects.toThrow('not a decimal string');
  });

  it('should reject an unsupported display currency before searching', async () => {
    const { service, requests, getDisplayRate } = setup([hit(1)]);
    getDisplayRate.mockRejectedValueOnce(new Error('CURRENCY_NOT_SUPPORTED'));

    await expect(service.searchProducts(params({ currency: 'EUR' }))).rejects.toThrow('CURRENCY_NOT_SUPPORTED');
    expect(requests).toHaveLength(0);
  });

  it('should return an empty page for no hits', async () => {
    const { service } = setup([]);

    await expect(service.searchProducts(params())).resolves.toEqual({
      data: [],
      meta: { nextCursor: null, hasMore: false },
      facets: { categories: [], priceRange: { min: null, max: null, currency: 'USD', displayMin: null, displayMax: null, displayCurrency: 'USD' } },
    });
  });
});

const priceHit = (n: number, usd: string, over: Record<string, unknown> = {}): ProductHit => ({
  ...hit(n, { display_prices: { USD: usd, THB: '999.0000' }, ...over }),
  sort: [Number(usd), id(n)],
});

describe('ProductSearchService filters, sorting and facets', () => {
  it('should pass the filters and sort to the query, prices as the strings the client sent', async () => {
    const { service, requests } = setup([]);

    await service.searchProducts(params({ category: 'cameras', priceMin: '10.50', priceMax: '99.9900', inStock: true, sortBy: 'priceAsc' }));

    expect(requests[0]?.post_filter).toEqual({
      bool: { filter: [{ term: { category_path: 'cameras' } }, { range: { 'display_prices.USD': { gte: '10.50', lte: '99.9900' } } }, { term: { in_stock: true } }, { exists: { field: 'display_prices.USD' } }] },
    });
    expect(requests[0]?.sort).toEqual([{ 'display_prices.USD': { order: 'asc' } }, { product_id: { order: 'asc' } }]);
  });

  it('should render the category facet with id, slug and count, the slug being the leaf of the path', async () => {
    const aggregations = {
      categories: {
        by_category: {
          buckets: [
            { key: id(900), doc_count: 12, sample: { hits: { hits: [{ _source: { category_path: ['electronics', 'cameras'] } }] } } },
            { key: id(901), doc_count: 3, sample: { hits: { hits: [{ _source: { category_path: [] } }] } } },
          ],
        },
      },
    };
    const { service } = setup([], {}, aggregations);

    const { facets } = await service.searchProducts(params());

    expect(facets?.categories).toEqual([{ id: id(900), slug: 'cameras', name: 'cameras', count: 12 }]);
  });

  it('should render the USD price range with the base scale and no float artefacts', async () => {
    const aggregations = { price_base: { min: { value: 9.99 }, max: { value: 999 } } };
    const { service } = setup([], {}, aggregations);

    const { facets } = await service.searchProducts(params());

    expect(facets?.priceRange).toEqual({ min: '9.99', max: '999.00', currency: 'USD', displayMin: '9.99', displayMax: '999.00', displayCurrency: 'USD' });
  });

  it('should render display bounds in the buyer currency with its scale, and null both when no product has a price there', async () => {
    const jpy: DisplayRate = { nativeScale: 2, displayScale: 0, fxRate: '150.00000000', fxAsOf: AS_OF, fxStale: false };
    const withPrices = setup([], { 'USD>JPY': jpy }, { price_base: { min: { value: 10 }, max: { value: 20 } }, price_display: { min: { value: 1500 }, max: { value: 3000.5 } } });
    const without = setup([], { 'USD>JPY': jpy }, { price_base: { min: { value: null }, max: { value: null } }, price_display: { min: { value: null }, max: { value: null } } });

    const a = await withPrices.service.searchProducts(params({ currency: 'JPY' }));
    const b = await without.service.searchProducts(params({ currency: 'JPY' }));

    expect(a.facets?.priceRange).toEqual({ min: '10.00', max: '20.00', currency: 'USD', displayMin: '1500', displayMax: '3001', displayCurrency: 'JPY' });
    expect(b.facets?.priceRange).toMatchObject({ min: null, max: null, displayMin: null, displayMax: null });
  });

  it('should continue a price sort from the price string, not the float sort value', async () => {
    const first = setup([priceHit(1, '19.9900'), priceHit(2, '20.0000'), priceHit(3, '20.0000')]);
    const { meta } = await first.service.searchProducts(params({ limit: 2, sortBy: 'priceAsc' }));
    const second = setup([]);

    await second.service.searchProducts(params({ limit: 2, sortBy: 'priceAsc', cursor: meta.nextCursor as string }));

    expect(second.requests[0]?.search_after).toEqual(['20.0000', id(2)]);
  });

  it('should continue a newest sort from the epoch millis of the last hit', async () => {
    const at = (n: number, ms: number): ProductHit => ({ ...hit(n), sort: [ms, id(n)] });
    const first = setup([at(1, 1765000000000), at(2, 1764000000000), at(3, 1763000000000)]);
    const { meta } = await first.service.searchProducts(params({ limit: 2, sortBy: 'newest' }));
    const second = setup([]);

    await second.service.searchProducts(params({ limit: 2, sortBy: 'newest', cursor: meta.nextCursor as string }));

    expect(second.requests[0]?.search_after).toEqual([1764000000000, id(2)]);
  });

  it('should report score 0 on a field sort', async () => {
    const { service } = setup([priceHit(1, '19.9900')]);

    const { data } = await service.searchProducts(params({ sortBy: 'priceDesc' }));

    expect(data[0]?.score).toBe(0);
  });

  it('should refuse a price sort hit whose indexed price is a JSON number', async () => {
    const { service } = setup([priceHit(1, '19.9900', { display_prices: { USD: 19.99 } }), priceHit(2, '20.0000')]);

    await expect(service.searchProducts(params({ limit: 1, sortBy: 'priceAsc' }))).rejects.toThrow('not a decimal string');
  });

  it.each([
    ['a different category', { category: 'lenses' }],
    ['a different price bound', { priceMin: '5' }],
    ['inStock', { inStock: true }],
    ['a different sort', { sortBy: 'newest' as const }],
  ])('should reject a cursor issued under %s', async (_name, change) => {
    const first = setup([hit(1), hit(2), hit(3)]);
    const { meta } = await first.service.searchProducts(params({ limit: 2, category: 'cameras' }));

    await expect(setup([]).service.searchProducts(params({ cursor: meta.nextCursor as string, ...change }))).rejects.toThrow(InvalidCursorError);
  });

  it('should reject a price cursor with a malformed price before it reaches Elasticsearch', async () => {
    const scope = cursorScope({ q: 'camera', currency: 'USD', sortBy: 'priceAsc' });
    const cursor = encodeCursor({ id: id(1), price: '1e9;drop' }, scope);
    const { service, requests } = setup([]);

    await expect(service.searchProducts(params({ sortBy: 'priceAsc', cursor }))).rejects.toThrow(InvalidCursorError);
    expect(requests).toHaveLength(0);
  });

  it('should tie a price cursor to the currency it was issued under', () => {
    expect(cursorScope({ q: 'a', currency: 'USD', sortBy: 'priceAsc' })).not.toBe(cursorScope({ q: 'a', currency: 'THB', sortBy: 'priceAsc' }));
    expect(cursorScope({ q: 'a', currency: 'USD' })).toBe(cursorScope({ q: 'a', currency: 'THB' }));
  });
  it('should round the lower price bounds down and the upper bounds up at the currency scale', async () => {
    const jpy: DisplayRate = { nativeScale: 2, displayScale: 0, fxRate: '150.00000000', fxAsOf: AS_OF, fxStale: false };
    const aggs = { price_base: { min: { value: 10.0049 }, max: { value: 20.0001 } }, price_display: { min: { value: 1500.9 }, max: { value: 3000.1 } } };
    const { service } = setup([], { 'USD>JPY': jpy }, aggs);

    const { facets } = await service.searchProducts(params({ currency: 'JPY' }));

    expect(facets?.priceRange).toMatchObject({ min: '10.00', max: '20.01', displayMin: '1500', displayMax: '3001' });
  });

  it('should return facets on the first page only, and ask for no aggregations on a cursor page', async () => {
    const first = setup([hit(1), hit(2), hit(3)]);
    const page = await first.service.searchProducts(params({ limit: 2 }));
    const second = setup([hit(3)]);

    const later = await second.service.searchProducts(params({ limit: 2, cursor: page.meta.nextCursor as string }));

    expect({ firstHasFacets: page.facets !== undefined, laterHasFacets: 'facets' in later, aggs: second.requests[0]?.aggs }).toEqual({ firstHasFacets: true, laterHasFacets: false, aggs: undefined });
  });

  it('should skip a category bucket with no slug in its path and log a warning', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const aggs = { categories: { by_category: { buckets: [{ key: id(901), doc_count: 3, sample: { hits: { hits: [{ _source: {} }] } } }] } } };
    const { service } = setup([], {}, aggs);

    const { facets } = await service.searchProducts(params());

    expect(facets?.categories).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('should reject a newest cursor whose epoch millis is out of range', async () => {
    const cursor = encodeCursor({ id: id(1), createdAt: '999999999999999' }, cursorScope({ q: 'camera', currency: 'USD', sortBy: 'newest' }));

    await expect(setup([]).service.searchProducts(params({ sortBy: 'newest', cursor }))).rejects.toThrow(InvalidCursorError);
  });

  it('should fail with a clear error when a price-sorted hit has no decimal-string display price', async () => {
    const { service } = setup([priceHit(1, '19.9900', { display_prices: { THB: '1.0000' } })]);

    await expect(service.searchProducts(params({ sortBy: 'priceAsc' }))).rejects.toThrow('display_prices.USD is not a decimal string');
  });

  it('should look rates up concurrently, once per distinct native currency', async () => {
    const jpyRate: DisplayRate = { nativeScale: 0, displayScale: 2, fxRate: '0.00670000', fxAsOf: AS_OF, fxStale: false };
    const { service, getDisplayRate } = setup(
      [hit(1, { lowest_offer_currency_code: 'JPY', lowest_offer_amount: '1500' }), hit(2, { lowest_offer_currency_code: 'JPY', lowest_offer_amount: '900' }), hit(3)],
      { 'JPY>USD': jpyRate },
    );

    await service.searchProducts(params({ limit: 3 }));

    expect(getDisplayRate.mock.calls.map((c) => c.join('>')).sort()).toEqual(['JPY>USD', 'USD>USD']);
  });

  it('should filter and sort on the product-level lowest-offer rollup, not on per-offer fields (ADR-0036)', async () => {
    const { service, requests } = setup([]);

    await service.searchProducts(params({ inStock: true, priceMax: '50', sortBy: 'priceAsc' }));

    const text = JSON.stringify(requests[0]);
    expect(text).toContain('"in_stock":true');
    expect(text).toContain('display_prices.USD');
    expect(text).not.toMatch(/offers\.(available_qty|amount|display_prices)/);
  });
});

describe('HttpProductSearchClient', () => {
  const options = { node: 'http://es:9200/', timeoutMs: 100 };
  const request = { query: {}, sort: [], size: 1, track_total_hits: false, _source: [] } as ProductSearchRequest;

  it('should POST to the products index and return the hits', async () => {
    const calls: string[] = [];
    const fetchFn: SearchFetch = (url) => {
      calls.push(url);
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify({ hits: { hits: [hit(1)] } })) });
    };

    const hits = await new HttpProductSearchClient(options, fetchFn).search(request);

    expect({ calls, n: hits.hits.length }).toEqual({ calls: ['http://es:9200/products/_search'], n: 1 });
  });

  it('should answer 503 when Elasticsearch is unreachable, never a raw error', async () => {
    const fetchFn: SearchFetch = () => Promise.reject(new TypeError('fetch failed'));

    await expect(new HttpProductSearchClient(options, fetchFn).search(request)).rejects.toThrow(ServiceUnavailableError);
  });

  it('should answer 503 on a non-2xx response without echoing its body', async () => {
    const fetchFn: SearchFetch = () => Promise.resolve({ ok: false, status: 500, text: () => Promise.resolve('secret internals') });

    const error = await new HttpProductSearchClient(options, fetchFn).search(request).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableError);
    expect(JSON.stringify(error)).not.toContain('secret internals');
  });
});
