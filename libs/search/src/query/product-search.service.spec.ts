import type { PricingApplicationService, DisplayRate } from '@lib/pricing';
import { InvalidCursorError, ServiceUnavailableError } from '@lib/shared';

import { HttpProductSearchClient, type IProductSearchClient, type ProductHit, type SearchFetch } from './product-search.client';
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

function setup(hits: ProductHit[], rates: Record<string, DisplayRate> = {}) {
  const requests: ProductSearchRequest[] = [];
  const client: IProductSearchClient = {
    search: (request) => {
      requests.push(request);
      return Promise.resolve(hits);
    },
  };
  const getDisplayRate = jest.fn((native: string, display: string) => {
    const rate = rates[`${native}>${display}`] ?? (native === display ? SAME : undefined);
    return rate === undefined ? Promise.reject(new Error(`no rate ${native}>${display}`)) : Promise.resolve(rate);
  });
  const service = new ProductSearchService(client, { getDisplayRate } as unknown as PricingApplicationService);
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
    expect(cursorScope(' camera ')).toBe(cursorScope('camera'));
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

    await expect(service.searchProducts(params())).resolves.toEqual({ data: [], meta: { nextCursor: null, hasMore: false } });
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

    expect({ calls, n: hits.length }).toEqual({ calls: ['http://es:9200/products/_search'], n: 1 });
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
