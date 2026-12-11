import { CatalogHttpModule } from '@catalog/http';
import { Global, Module, UnauthorizedException, type CanActivate, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PricingHttpModule } from '@pricing/http';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';

import { AppLoggerModule, configureApp, configureObservability, SKIP_JWT_AUTH_KEY } from '@lib/shared';

import { startTestDatabase, type TestDatabase } from '../../../tools/test-db';
import { InterimReadersModule } from '../src/interim/interim-readers.module';

jest.setTimeout(180_000);

const NOW_SQL = "'2026-01-01T00:00:00Z'";
const UNKNOWN = '019b0000-0000-7000-8000-0000000009ff';

function globalDataSourceModule(dataSource: DataSource): new () => object {
  @Global()
  @Module({ providers: [{ provide: DataSource, useValue: dataSource }], exports: [DataSource] })
  class TestDatabaseModule {}
  return TestDatabaseModule;
}

/**
 * The repo has no JwtAuthGuard yet (it belongs with identity). This stand-in has the one behaviour that matters
 * here: a global guard that answers 401 without a Bearer token unless the route carries @SkipJwtAuth(), the
 * metadata the real guard will read. It proves every catalog route is exempt, so anonymous access keeps working
 * when the real guard lands.
 */
class StandInJwtGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const skip = this.reflector.getAllAndOverride<boolean | undefined>(SKIP_JWT_AUTH_KEY, [context.getHandler(), context.getClass()]);
    const header = context.switchToHttp().getRequest<{ headers: Record<string, string | undefined> }>().headers['authorization'];
    if (skip === true || header !== undefined) {
      return true;
    }
    throw new UnauthorizedException();
  }
}

/**
 * The real CatalogHttpModule wired as apps/api wires it (real pricing module, interim seller and stock readers)
 * over real Postgres with the real migrations: the SQL adapters, the cross-domain ports and the HTTP contract.
 * It lives in apps/api because apps/catalog may not import apps/pricing.
 */
describe('catalog endpoints (real Postgres, real migrations)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let app: INestApplication;
  const http = (): App => app.getHttpServer() as App;
  const one = async (sql: string): Promise<string> => (await dataSource.query<Array<{ id: string }>>(sql))[0]!.id;

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({ FX_STALE_AFTER_HOURS: 24, SERVICE_NAME: 'aliceut-api-test', LOG_LEVEL: 'fatal' })] }),
        AppLoggerModule.forRoot(),
        globalDataSourceModule(dataSource),
        CatalogHttpModule.register({ providers: [PricingHttpModule, InterimReadersModule] }),
      ],
      providers: [{ provide: APP_GUARD, useFactory: (reflector: Reflector): StandInJwtGuard => new StandInJwtGuard(reflector), inject: [Reflector] }],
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

  const category = (name: string, parent: string | null = null): Promise<string> =>
    one(
      `INSERT INTO catalog.category (name, slug, parent_id, created_at, updated_at) VALUES ('${name}', lower('${name}') || '-' || uuidv7(), ${parent === null ? 'NULL' : `'${parent}'`}, ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
    );

  async function product(status = 'ACTIVE'): Promise<{ productId: string; variantId: string }> {
    const cat = await category('c');
    const productId = await one(
      `INSERT INTO catalog.product (category_id, title, brand, description, status, attributes, created_at, updated_at)
       VALUES ('${cat}', 'Headphones', 'Sony', 'desc', '${status}', '{"material":"abs"}'::jsonb, ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
    );
    const variantId = await one(
      `INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at) VALUES ('${productId}', 'BLK', '{"variantLabel":"Black / M"}'::jsonb, ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
    );
    await dataSource.query(`INSERT INTO catalog.product_image (product_id, storage_key, alt_text, position, created_at, updated_at) VALUES
      ('${productId}', 'products/x/2.jpg', NULL, 1, ${NOW_SQL}, ${NOW_SQL}), ('${productId}', 'products/x/1.jpg', 'front', 0, ${NOW_SQL}, ${NOW_SQL})`);
    return { productId, variantId };
  }

  async function seller(opts: { kyc?: string; suspension?: string; name?: string } = {}): Promise<string> {
    const { kyc = 'APPROVED', suspension = 'ACTIVE', name = 'Acme' } = opts;
    const user = await one(
      `INSERT INTO identity."user" (email, full_name, account_type, status, created_at, updated_at) VALUES ('u-' || uuidv7() || '@example.com', 'U', 'B2C', 'ACTIVE', ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
    );
    return one(
      `INSERT INTO seller.seller_profile (user_id, business_name, tax_id, address_line_1, city, postal_code, country_code, kyc_status, suspension_status, created_at, updated_at)
       VALUES ('${user}', '${name}', 'T', '1 St', 'BKK', '10110', 'TH', '${kyc}', '${suspension}', ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
    );
  }

  async function offer(p: { productId: string; variantId: string }, sellerId: string, amount: string | null, opts: { currency?: string; status?: string; stock?: number } = {}): Promise<string> {
    const { currency = 'USD', status = 'ACTIVE', stock } = opts;
    const id = await one(
      `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at)
       VALUES ('${sellerId}', '${p.productId}', '${p.variantId}', '${currency}', '${status}', ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
    );
    if (amount !== null) {
      await dataSource.query(`INSERT INTO pricing.offer_price (offer_id, amount, price_type, created_at, updated_at) VALUES ('${id}', ${amount}, 'LIST', ${NOW_SQL}, ${NOW_SQL})`);
    }
    if (stock !== undefined) {
      await dataSource.query(`INSERT INTO inventory.stock (offer_id, product_id, on_hand_qty, reserved_qty, created_at, updated_at) VALUES ('${id}', '${p.productId}', ${stock}, 2, ${NOW_SQL}, ${NOW_SQL})`);
    }
    return id;
  }

  const sale = (offerId: string, amount: string): Promise<unknown> =>
    dataSource.query(
      `INSERT INTO pricing.offer_price (offer_id, amount, price_type, starts_at, ends_at, created_at, updated_at) VALUES ('${offerId}', ${amount}, 'SALE', '2020-01-01T00:00:00Z', '2099-01-01T00:00:00Z', ${NOW_SQL}, ${NOW_SQL})`,
    );
  const setRate = (base: string, quote: string, rate: string): Promise<unknown> =>
    dataSource.query(
      `INSERT INTO pricing.fx_rate (base_currency_code, quote_currency_code, rate, as_of, provider, created_at, updated_at) VALUES ('${base}', '${quote}', ${rate}, now(), 'test', ${NOW_SQL}, ${NOW_SQL})
       ON CONFLICT (base_currency_code, quote_currency_code) DO UPDATE SET rate = EXCLUDED.rate, as_of = EXCLUDED.as_of`,
    );

  // The category tree is cached in process for 60s, so the tree test below must be the first read of the list route.
  describe('GET /catalog/categories', () => {
    it('should return the nested tree with roots first, PUBLIC and without pagination', async () => {
      const root = await category('Zroot');
      const child = await category('Achild', root);

      const res = await request(http()).get('/api/v1/catalog/categories').expect(200);

      const node = (res.body.data as Array<{ id: string; children: Array<{ id: string; parentId: string }> }>).find((n) => n.id === root);
      expect(node?.children).toEqual([expect.objectContaining({ id: child, parentId: root, children: [] })]);
      expect(res.body.meta).toBeUndefined();
    });
  });

  describe('GET /catalog/categories/:categoryId', () => {
    it('should return the category with its direct children', async () => {
      const root = await category('R2');
      const child = await category('K2', root);
      await category('G2', child);

      const res = await request(http()).get(`/api/v1/catalog/categories/${root}`).expect(200);

      expect(res.body.data).toMatchObject({ id: root, parentId: null, name: 'R2' });
      expect(res.body.data.children.map((c: { id: string }) => c.id)).toEqual([child]);
    });

    it('should answer 404 for an unknown id and for a malformed id, in the error envelope', async () => {
      const unknown = await request(http()).get(`/api/v1/catalog/categories/${UNKNOWN}`).expect(404);
      await request(http()).get('/api/v1/catalog/categories/not-a-uuid').expect(404);

      expect(unknown.body).toEqual({ statusCode: 404, error: 'CATEGORY_NOT_FOUND', message: 'Category not found' });
    });
  });

  describe('anonymous access behind a global auth guard', () => {
    it('should answer 200 on every catalog route with no credentials behind the global guard', async () => {
      const p = await product();
      await offer(p, await seller(), '10.0000');
      const cat = await category('Anon');

      await request(http()).get('/api/v1/catalog/categories').expect(200);
      await request(http()).get(`/api/v1/catalog/categories/${cat}`).expect(200);
      await request(http()).get(`/api/v1/catalog/products/${p.productId}`).expect(200);
      await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=USD`).expect(200);
      await request(http()).get('/api/v1/catalog/unmarked').expect(404);
    });

    it('should send Cache-Control: public, max-age=60 on both category routes', async () => {
      const cat = await category('Cached');

      const list = await request(http()).get('/api/v1/catalog/categories').expect(200);
      const one = await request(http()).get(`/api/v1/catalog/categories/${cat}`).expect(200);

      expect(list.headers['cache-control']).toBe('public, max-age=60');
      expect(one.headers['cache-control']).toBe('public, max-age=60');
    });
  });

  describe('GET /catalog/products/:productId', () => {
    it('should return variants, ordered images and offers, with the price only inside the offer', async () => {
      const p = await product();
      const s = await seller({ name: 'Acme' });
      const o = await offer(p, s, '119.9900', { stock: 12 });
      await sale(o, '99.9900');

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}`).expect(200);

      expect(res.body.data).toMatchObject({ id: p.productId, title: 'Headphones', brand: 'Sony', description: 'desc', status: 'ACTIVE', attributes: { material: 'abs' } });
      expect(res.body.data.variants).toEqual([{ id: p.variantId, sku: 'BLK', attributes: { variantLabel: 'Black / M' } }]);
      expect(res.body.data.images).toEqual([
        { storageKey: 'products/x/1.jpg', altText: 'front', position: 0 },
        { storageKey: 'products/x/2.jpg', altText: null, position: 1 },
      ]);
      expect(res.body.data.offers).toEqual([
        {
          offerId: o,
          sellerId: s,
          sellerName: 'Acme',
          variantId: p.variantId,
          variantLabel: 'Black / M',
          effectivePrice: { amount: '99.99', currency: 'USD', priceType: 'SALE', compareAtAmount: '119.99', saleEndsAt: '2099-01-01T00:00:00.000Z' },
          availableQty: 10,
          status: 'ACTIVE',
        },
      ]);
      const rest = { ...(res.body.data as Record<string, unknown>), offers: undefined };
      expect(JSON.stringify(rest)).not.toMatch(/amount|price/i);
    });

    it('should keep an offer with no stock row at availableQty 0', async () => {
      const p = await product();
      const o = await offer(p, await seller(), '10.0000');

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}`).expect(200);

      expect(res.body.data.offers).toEqual([expect.objectContaining({ offerId: o, availableQty: 0 })]);
    });

    it('should hide offers of an unapproved or suspended seller and non-ACTIVE offers', async () => {
      const p = await product();
      await offer(p, await seller({ kyc: 'PENDING_KYC' }), '10.0000');
      await offer(p, await seller({ suspension: 'SUSPENDED' }), '10.0000');
      await offer(p, await seller(), '10.0000', { status: 'REMOVED' });
      await offer(p, await seller(), '10.0000', { status: 'FLAGGED' });
      const visible = await offer(p, await seller(), '10.0000');

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}`).expect(200);

      expect(res.body.data.offers.map((o: { offerId: string }) => o.offerId)).toEqual([visible]);
    });

    it('should answer 404 for a removed (soft-deleted) product, an unknown id and a malformed id', async () => {
      const removed = await product('REMOVED');
      await offer(removed, await seller(), '10.0000');

      const res = await request(http()).get(`/api/v1/catalog/products/${removed.productId}`).expect(404);
      await request(http()).get(`/api/v1/catalog/products/${UNKNOWN}`).expect(404);
      await request(http()).get('/api/v1/catalog/products/nope').expect(404);

      expect(res.body).toEqual({ statusCode: 404, error: 'PRODUCT_NOT_FOUND', message: 'Product not found' });
    });
  });

  describe('price windows, scales and FX staleness', () => {
    const addSale = (offerId: string, amount: string, starts: string, ends: string): Promise<unknown> =>
      dataSource.query(`INSERT INTO pricing.offer_price (offer_id, amount, price_type, starts_at, ends_at, created_at, updated_at) VALUES ('${offerId}', ${amount}, 'SALE', '${starts}', '${ends}', ${NOW_SQL}, ${NOW_SQL})`);

    it('should render a JPY offer without decimals on the detail', async () => {
      const p = await product();
      await offer(p, await seller(), '1000.0000', { currency: 'JPY' });

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}`).expect(200);

      expect(res.body.data.offers[0].effectivePrice).toMatchObject({ amount: '1000', currency: 'JPY' });
    });

    it('should ignore an expired and a future SALE and resolve LIST', async () => {
      const p = await product();
      const o = await offer(p, await seller(), '50.0000');
      await addSale(o, '1.0000', '2020-01-01T00:00:00Z', '2020-02-01T00:00:00Z');
      await addSale(o, '2.0000', '2098-01-01T00:00:00Z', '2099-01-01T00:00:00Z');

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}`).expect(200);

      expect(res.body.data.offers[0].effectivePrice).toMatchObject({ amount: '50.00', priceType: 'LIST', compareAtAmount: null, saleEndsAt: null });
    });

    it('should let a live SALE decide the default offer', async () => {
      const p = await product();
      const cheapList = await offer(p, await seller(), '20.0000');
      const saleOffer = await offer(p, await seller(), '30.0000');
      await sale(saleOffer, '5.0000');

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=USD`).expect(200);

      expect(res.body.data.map((o: { id: string }) => o.id)).toEqual([saleOffer, cheapList]);
      expect(res.body.data[0].effectivePrice).toMatchObject({ amount: '5.00', priceType: 'SALE', compareAtAmount: '30.00' });
    });

    it('should convert with an old rate and mark it stale', async () => {
      const p = await product();
      await offer(p, await seller(), '10.0000');
      await dataSource.query(
        `INSERT INTO pricing.fx_rate (base_currency_code, quote_currency_code, rate, as_of, provider, created_at, updated_at) VALUES ('USD', 'SGD', 1.35000000, '2020-01-01T00:00:00Z', 'test', ${NOW_SQL}, ${NOW_SQL})
         ON CONFLICT (base_currency_code, quote_currency_code) DO UPDATE SET rate = EXCLUDED.rate, as_of = EXCLUDED.as_of`,
      );

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=SGD`).expect(200);

      expect(res.body.data[0].effectivePrice).toMatchObject({ displayAmount: '13.50', fxRate: '1.35000000', fxStale: true });
    });

    it('should drop a suspended seller from the offers list, and accept a lower-case currency', async () => {
      const p = await product();
      await offer(p, await seller({ suspension: 'SUSPENDED' }), '1.0000');
      const ok = await offer(p, await seller(), '9.0000');

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=usd`).expect(200);

      expect(res.body.data.map((o: { id: string }) => o.id)).toEqual([ok]);
    });
  });

  describe('GET /catalog/products/:productId/offers', () => {
    it('should list the cheapest offer in the display currency first, converting across native currencies', async () => {
      const p = await product();
      const usd = await offer(p, await seller({ name: 'UsdShop' }), '10.0000', { stock: 5 });
      const thb = await offer(p, await seller({ name: 'ThbShop' }), '300.0000', { currency: 'THB' });
      await setRate('USD', 'THB', '34.40000000');

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=THB`).expect(200);

      // 10 USD = 344.00 THB, 300 THB = 300.00 THB: the THB offer is cheaper in THB.
      expect(res.body.data.map((o: { id: string }) => o.id)).toEqual([thb, usd]);
      expect(res.body.data[1]).toMatchObject({
        id: usd,
        sellerName: 'UsdShop',
        variantId: p.variantId,
        status: 'ACTIVE',
        availableQty: 3,
        effectivePrice: { amount: '10.00', currency: 'USD', priceType: 'LIST', displayAmount: '344.00', displayCurrency: 'THB', fxRate: '34.40000000', fxStale: false },
      });
      expect(res.body.data[0].effectivePrice).toMatchObject({ amount: '300.00', currency: 'THB', displayAmount: '300.00', displayCurrency: 'THB', fxRate: null, fxAsOf: null, fxStale: false });
    });

    it('should break an exact tie by the lower offer id', async () => {
      const p = await product();
      const a = await offer(p, await seller(), '10.0000');
      const b = await offer(p, await seller(), '10.0000');

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=USD`).expect(200);

      expect(res.body.data.map((o: { id: string }) => o.id)).toEqual([a, b].sort());
    });

    it('should resolve the display currency from Accept-Language when currency is absent, USD without it', async () => {
      const p = await product();
      await offer(p, await seller(), '10.0000');
      await setRate('USD', 'THB', '34.40000000');

      const th = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers`).set('Accept-Language', 'th-TH,th;q=0.9').expect(200);
      const none = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers`).expect(200);
      const explicit = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=JPY`).set('Accept-Language', 'th-TH').expect(200);

      expect(th.body.data[0].effectivePrice).toMatchObject({ displayCurrency: 'THB', displayAmount: '344.00' });
      expect(none.body.data[0].effectivePrice.displayCurrency).toBe('USD');
      expect(explicit.body.data[0].effectivePrice.displayCurrency).toBe('JPY');
    });

    it('should return null display fields for a pair with no stored rate and rank that offer last', async () => {
      const p = await product();
      const sgd = await offer(p, await seller(), '1.0000', { currency: 'SGD' });
      const usd = await offer(p, await seller(), '999.0000');
      await setRate('USD', 'JPY', '150.00000000');

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=JPY`).expect(200);

      expect(res.body.data.map((o: { id: string }) => o.id)).toEqual([usd, sgd]);
      expect(res.body.data[1].effectivePrice).toMatchObject({ displayAmount: null, displayCurrency: 'JPY', fxRate: null, fxAsOf: null, fxStale: null });
    });

    it('should answer 422 for an unsupported currency, 400 for a malformed one, and 404 for a missing product', async () => {
      const p = await product();

      const unsupported = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=EUR`).expect(422);
      const malformed = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=th1`).expect(400);
      await request(http()).get(`/api/v1/catalog/products/${UNKNOWN}/offers?currency=USD`).expect(404);
      const removed = await product('REMOVED');
      await request(http()).get(`/api/v1/catalog/products/${removed.productId}/offers`).expect(404);

      expect(unsupported.body).toMatchObject({ statusCode: 422, error: 'CURRENCY_NOT_SUPPORTED' });
      expect(malformed.body).toMatchObject({ statusCode: 400, error: 'BAD_REQUEST', errors: [{ field: 'currency' }] });
    });

    it('should omit an offer that has no live price rather than failing the list', async () => {
      const p = await product();
      await offer(p, await seller(), null);
      const priced = await offer(p, await seller(), '5.0000');

      const res = await request(http()).get(`/api/v1/catalog/products/${p.productId}/offers?currency=USD`).expect(200);

      expect(res.body.data.map((o: { id: string }) => o.id)).toEqual([priced]);
    });
  });
});
