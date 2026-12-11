import { Global, Module, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';

import { PRICING_DISPLAY_RATE_READER, PRODUCT_SEARCH_CLIENT, type DisplayRate, type ProductHit, type ProductSearchRequest } from '@lib/contracts';
import { AppLoggerModule, configureApp, configureObservability } from '@lib/shared';

import { SearchHttpModule } from '../search-http.module';

const id = (n: number): string => `019b0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SAME: DisplayRate = { nativeScale: 2, displayScale: 2, fxRate: null, fxAsOf: null, fxStale: false };

const hit = (n: number): ProductHit => ({
  sort: [2 - n / 100, id(n)],
  _source: {
    product_id: id(n),
    title: `P${String(n)}`,
    brand: 'Sony',
    category_id: id(900),
    category_path: ['electronics'],
    images: [],
    in_stock: true,
    lowest_offer_id: id(500 + n),
    lowest_offer_amount: '99.99',
    lowest_offer_currency_code: 'USD',
    lowest_offer_price_type: 'LIST',
    display_prices: { USD: '99.9900' },
  },
});

const aggregations = {
  categories: { by_category: { buckets: [{ key: id(900), doc_count: 3, sample: { hits: { hits: [{ _source: { category_path: ['electronics'] } }] } } }] } },
  price_base: { min: { value: 9.99 }, max: { value: 999 } },
};

@Global()
@Module({
  providers: [{ provide: PRICING_DISPLAY_RATE_READER, useValue: { getDisplayRate: () => Promise.resolve(SAME) } }],
  exports: [PRICING_DISPLAY_RATE_READER],
})
class FakePricingModule {}

describe('GET /api/v1/search/products (Elasticsearch faked)', () => {
  let app: INestApplication;
  const requests: ProductSearchRequest[] = [];
  let hits: ProductHit[] = [];
  const http = (): App => app.getHttpServer() as App;
  const get = (query: string) => request(http()).get(`/api/v1/search/products${query}`);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ ELASTICSEARCH_NODE: 'http://es:9200', SERVICE_NAME: 'aliceut-api-test', LOG_LEVEL: 'fatal' })] }),
        AppLoggerModule.forRoot(),
        SearchHttpModule.register({ displayRates: [FakePricingModule] }),
      ],
    })
      .overrideProvider(PRODUCT_SEARCH_CLIENT)
      .useValue({
        search: (req: ProductSearchRequest) => {
          requests.push(req);
          return Promise.resolve({ hits, aggregations: req.aggs === undefined ? {} : aggregations });
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app, configureObservability(app));
    await app.init();
  });

  beforeEach(() => {
    requests.length = 0;
    hits = [hit(1)];
  });

  afterAll(async () => {
    await app.close();
  });

  it('should turn inStock=true into a boolean filter and return facets with the data', async () => {
    const res = await get('?q=camera&inStock=true&category=electronics&priceMin=10&sortBy=priceAsc').expect(200);

    expect(JSON.stringify(requests[0]?.post_filter)).toContain('"in_stock":true');
    expect(res.body).toMatchObject({
      data: [{ productId: id(1) }],
      facets: { categories: [{ id: id(900), slug: 'electronics', count: 3 }], priceRange: { min: '9.99', max: '999.00', currency: 'USD' } },
      meta: { hasMore: false },
    });
  });

  it('should answer 400 when priceMin is above priceMax', async () => {
    await get('?priceMin=100&priceMax=99.99').expect(400);
    expect(requests).toHaveLength(0);
  });

  it.each(['?inStock=yes', '?sortBy=rating', '?priceMin=abc', '?minRating=4'])('should answer 400 for %s', async (query) => {
    await get(query).expect(400);
  });

  it('should answer 400 for a cursor reused under a different sortBy, currency or filter', async () => {
    hits = [hit(1), hit(2), hit(3)];
    const first = await get('?q=camera&limit=2&category=cameras').expect(200);
    const cursor = (first.body as { meta: { nextCursor: string } }).meta.nextCursor;

    await get(`?q=camera&limit=2&category=cameras&cursor=${cursor}`).expect(200);
    await get(`?q=camera&limit=2&category=cameras&sortBy=newest&cursor=${cursor}`).expect(400);
    await get(`?q=camera&limit=2&category=lenses&cursor=${cursor}`).expect(400);
    await get(`?q=camera&limit=2&category=cameras&priceMin=1&currency=THB&cursor=${cursor}`).expect(400);
  });

  it('should omit facets on a cursor page', async () => {
    hits = [hit(1), hit(2), hit(3)];
    const first = await get('?q=camera&limit=2').expect(200);
    const cursor = (first.body as { meta: { nextCursor: string } }).meta.nextCursor;

    const later = await get(`?q=camera&limit=2&cursor=${cursor}`).expect(200);

    expect(first.body).toHaveProperty('facets');
    expect(later.body).not.toHaveProperty('facets');
  });
});
