import { Global, Module, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';

import { AppLoggerModule, configureApp, configureObservability } from '@lib/shared';

import { PricingHttpModule } from './pricing-http.module';
import { startTestDatabase, type TestDatabase } from '../../../../tools/test-db';

jest.setTimeout(180_000);

const NOW_SQL = "'2026-01-01T00:00:00Z'";

/** Stands in for the api's global DatabaseModule, which PricingHttpModule expects to find. */
function globalDataSourceModule(dataSource: DataSource): new () => object {
  @Global()
  @Module({ providers: [{ provide: DataSource, useValue: dataSource }], exports: [DataSource] })
  class TestDatabaseModule {}
  return TestDatabaseModule;
}

/**
 * The real PricingHttpModule over real Postgres with the real migrations: the SQL adapter, the
 * resolution against live rows, and the HTTP contract, in one pass. Only config is stubbed.
 */
describe('GET /api/v1/pricing/offers/:offerId/effective-price (real Postgres, real migrations)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let app: INestApplication;
  const http = (): App => app.getHttpServer() as App;

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ FX_STALE_AFTER_HOURS: 24, SERVICE_NAME: 'aliceut-api-test', LOG_LEVEL: 'fatal' })] }),
        AppLoggerModule.forRoot(),
        globalDataSourceModule(dataSource),
        PricingHttpModule,
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, configureObservability(app));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await dataSource.destroy();
    await db.stop();
  });

  const one = async (sql: string): Promise<string> => (await dataSource.query<Array<{ id: string }>>(sql))[0]!.id;

  async function createOffer(opts: { currency?: string; status?: string } = {}): Promise<string> {
    const { currency = 'USD', status = 'ACTIVE' } = opts;
    const category = await one(`INSERT INTO catalog.category (name, slug, created_at, updated_at) VALUES ('c', 's-' || uuidv7(), ${NOW_SQL}, ${NOW_SQL}) RETURNING id`);
    const product = await one(`INSERT INTO catalog.product (category_id, title, status, created_at, updated_at) VALUES ('${category}', 'p', 'ACTIVE', ${NOW_SQL}, ${NOW_SQL}) RETURNING id`);
    const variant = await one(`INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at) VALUES ('${product}', 'DEFAULT', '{}'::jsonb, ${NOW_SQL}, ${NOW_SQL}) RETURNING id`);
    const user = await one(
      `INSERT INTO identity."user" (email, full_name, account_type, status, created_at, updated_at) VALUES ('u-' || uuidv7() || '@example.com', 'U', 'B2C', 'ACTIVE', ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
    );
    const seller = await one(
      `INSERT INTO seller.seller_profile (user_id, business_name, tax_id, address_line_1, city, postal_code, country_code, kyc_status, created_at, updated_at)
       VALUES ('${user}', 'Acme', 'T', '1 St', 'BKK', '10110', 'TH', 'APPROVED', ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
    );
    return one(
      `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at)
       VALUES ('${seller}', '${product}', '${variant}', '${currency}', '${status}', ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
    );
  }

  const addList = (offerId: string, amount: string): Promise<unknown> =>
    dataSource.query(
      `INSERT INTO pricing.offer_price (offer_id, amount, price_type, created_at, updated_at) VALUES ('${offerId}', ${amount}, 'LIST', ${NOW_SQL}, ${NOW_SQL})`,
    );
  const addSale = (offerId: string, amount: string, starts: string, ends: string, inactive = false): Promise<unknown> =>
    dataSource.query(
      `INSERT INTO pricing.offer_price (offer_id, amount, price_type, starts_at, ends_at, inactive_at, created_at, updated_at)
       VALUES ('${offerId}', ${amount}, 'SALE', '${starts}', '${ends}', ${inactive ? NOW_SQL : 'NULL'}, ${NOW_SQL}, ${NOW_SQL})`,
    );
  const setRate = (base: string, quote: string, rate: string, asOf: string): Promise<unknown> =>
    dataSource.query(
      `INSERT INTO pricing.fx_rate (base_currency_code, quote_currency_code, rate, as_of, provider, created_at, updated_at)
       VALUES ('${base}', '${quote}', ${rate}, '${asOf}', 'test', ${NOW_SQL}, ${NOW_SQL})
       ON CONFLICT (base_currency_code, quote_currency_code) DO UPDATE SET rate = EXCLUDED.rate, as_of = EXCLUDED.as_of`,
    );
  const get = (offerId: string, currency?: string): request.Test =>
    request(http()).get(`/api/v1/pricing/offers/${offerId}/effective-price${currency === undefined ? '' : `?currency=${currency}`}`);

  it('should return the LIST price in the offer currency, with the five display keys, for the same display currency', async () => {
    const offer = await createOffer();
    await addList(offer, '99.9900');

    const res = await get(offer, 'USD').expect(200);

    expect(res.body).toEqual({
      data: {
        offerId: offer,
        amount: '99.99',
        currency: 'USD',
        priceType: 'LIST',
        compareAtAmount: null,
        saleEndsAt: null,
        displayCurrency: 'USD',
        displayAmount: '99.99',
        fxRate: null,
        fxAsOf: null,
        fxStale: false,
      },
    });
  });

  it('should be PUBLIC: no credentials are needed', async () => {
    const offer = await createOffer();
    await addList(offer, '10');

    await request(http()).get(`/api/v1/pricing/offers/${offer}/effective-price?currency=USD`).expect(200);
  });

  it('should resolve a live SALE with compareAtAmount and saleEndsAt, and ignore an inactive or future one', async () => {
    const offer = await createOffer();
    await addList(offer, '119.9900');
    await addSale(offer, '99.9900', '2020-01-01T00:00:00Z', '2099-01-01T00:00:00Z');
    await addSale(offer, '50.0000', '2020-01-01T00:00:00Z', '2020-02-01T00:00:00Z', true);

    const res = await get(offer, 'USD').expect(200);

    expect(res.body.data).toMatchObject({ priceType: 'SALE', amount: '99.99', compareAtAmount: '119.99', saleEndsAt: '2099-01-01T00:00:00.000Z' });
  });

  it('should fall back to LIST when the only SALE has not started', async () => {
    const offer = await createOffer();
    await addList(offer, '119.9900');
    await addSale(offer, '99.9900', '2098-01-01T00:00:00Z', '2099-01-01T00:00:00Z');

    const res = await get(offer, 'USD').expect(200);

    expect(res.body.data).toMatchObject({ priceType: 'LIST', amount: '119.99', compareAtAmount: null, saleEndsAt: null });
  });

  it('should convert to another display currency with the stored rate, as strings, and mark a fresh rate not stale', async () => {
    const offer = await createOffer();
    await addList(offer, '99.9900');
    await setRate('USD', 'THB', '34.40000000', new Date().toISOString());

    const res = await get(offer, 'THB').expect(200);

    expect(res.body.data).toMatchObject({
      amount: '99.99',
      currency: 'USD',
      displayCurrency: 'THB',
      displayAmount: '3439.66',
      fxRate: '34.40000000',
      fxStale: false,
    });
    expect(typeof res.body.data.fxAsOf).toBe('string');
  });

  it('should mark a rate older than FX_STALE_AFTER_HOURS stale and still convert with it', async () => {
    const offer = await createOffer();
    await addList(offer, '10.0000');
    await setRate('USD', 'JPY', '150.00000000', '2020-01-01T00:00:00Z');

    const res = await get(offer, 'JPY').expect(200);

    expect(res.body.data).toMatchObject({ displayCurrency: 'JPY', displayAmount: '1500', fxStale: true });
  });

  it('should return a null display amount, rate, as-of and stale flag when no rate exists for the pair', async () => {
    const offer = await createOffer({ currency: 'SGD' });
    await addList(offer, '10.0000');

    const res = await get(offer, 'THB').expect(200);

    expect(res.body.data).toMatchObject({
      currency: 'SGD',
      amount: '10.00',
      displayCurrency: 'THB',
      displayAmount: null,
      fxRate: null,
      fxAsOf: null,
      fxStale: null,
    });
  });

  it('should render a zero-decimal offer currency without a fractional part', async () => {
    const offer = await createOffer({ currency: 'JPY' });
    await addList(offer, '1000.0000');

    const res = await get(offer, 'JPY').expect(200);

    expect(res.body.data).toMatchObject({ amount: '1000', currency: 'JPY', displayAmount: '1000' });
  });

  it('should answer 404 OFFER for an unknown offer, a non-ACTIVE offer and a malformed id', async () => {
    const inactive = await createOffer({ status: 'INACTIVE' });
    await addList(inactive, '10');

    for (const id of ['019b0000-0000-7000-8000-000000000000', inactive, 'not-a-uuid']) {
      const res = await get(id, 'USD').expect(404);
      expect(res.body).toMatchObject({ statusCode: 404, error: 'OFFER_NOT_FOUND' });
    }
  });

  it('should answer 422 CURRENCY_NOT_SUPPORTED for a currency sellers cannot price in', async () => {
    const offer = await createOffer();
    await addList(offer, '10');

    const res = await get(offer, 'EUR').expect(422);

    expect(res.body).toMatchObject({ statusCode: 422, error: 'CURRENCY_NOT_SUPPORTED' });
  });

  it('should answer 422 NO_ACTIVE_PRICE for an offer with no live LIST row, even with a live SALE', async () => {
    const empty = await createOffer();
    const saleOnly = await createOffer();
    await addSale(saleOnly, '5', '2020-01-01T00:00:00Z', '2099-01-01T00:00:00Z');

    for (const id of [empty, saleOnly]) {
      const res = await get(id, 'USD').expect(422);
      expect(res.body).toMatchObject({ statusCode: 422, error: 'NO_ACTIVE_PRICE', message: 'No active price available for this offer' });
    }
  });

  it('should answer 400 for a missing or malformed currency query parameter', async () => {
    const offer = await createOffer();
    await addList(offer, '10');

    for (const currency of [undefined, 'usd', 'US', 'USDX']) {
      const res = await get(offer, currency).expect(400);
      expect(res.body).toMatchObject({ statusCode: 400, error: 'BAD_REQUEST' });
      expect(res.body.errors[0].field).toBe('currency');
    }
  });

  it('should leave the database untouched: it is a read and writes no row and no outbox event', async () => {
    const offer = await createOffer();
    await addList(offer, '10');
    const before = await dataSource.query<Array<{ n: string }>>('SELECT (SELECT count(*) FROM pricing.offer_price) + (SELECT count(*) FROM platform.outbox_event) AS n');

    await get(offer, 'USD').expect(200);

    const after = await dataSource.query<Array<{ n: string }>>('SELECT (SELECT count(*) FROM pricing.offer_price) + (SELECT count(*) FROM platform.outbox_event) AS n');
    expect(after[0]?.n).toBe(before[0]?.n);
  });

  it('should keep a second currency a second offer: one offer never holds prices in two currencies', async () => {
    const usd = await createOffer({ currency: 'USD' });
    const thb = await createOffer({ currency: 'THB' });
    await addList(usd, '10.0000');
    await addList(thb, '350.0000');

    const a = await get(usd, 'USD').expect(200);
    const b = await get(thb, 'THB').expect(200);

    expect([a.body.data.currency, b.body.data.currency]).toEqual(['USD', 'THB']);
    const cols = await dataSource.query<Array<{ column_name: string }>>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'pricing' AND table_name = 'offer_price' AND column_name LIKE '%currency%'`,
    );
    expect(cols).toEqual([]);
  });

  it('should store no price on the product', async () => {
    const cols = await dataSource.query<Array<{ column_name: string }>>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'catalog' AND table_name = 'product' AND column_name ~ 'price|amount|currency'`,
    );

    expect(cols).toEqual([]);
  });
});
