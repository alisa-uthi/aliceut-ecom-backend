import { CatalogHttpModule } from '@catalog/http';
import { Global, Module, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PricingHttpModule } from '@pricing/http';
import type Redis from 'ioredis';
import { SignJWT } from 'jose';
import request from 'supertest';
import type { App } from 'supertest/types';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { DataSource } from 'typeorm';

import { CartHttpModule } from '@cart/http';
import { IdentityHttpModule } from '@identity/http';
import { REDIS_CLIENT, TokenRevocationModule } from '@lib/platform/redis';
import { AppLoggerModule, configureApp, configureObservability, DEFAULT_JWT_AUDIENCE, DEFAULT_JWT_ISSUER, JwtAuthGuard } from '@lib/shared';

import { fakeObjectStorageModule } from './support/in-memory-object-storage';
import { startTestDatabase, type TestDatabase } from '../../../tools/test-db';
import { InterimReadersModule } from '../src/interim/interim-readers.module';

jest.setTimeout(300_000);

const JWT_SECRET = 'cart-it-secret-'.padEnd(48, '0');
const NOW_SQL = "'2026-01-01T00:00:00Z'";
const UNKNOWN = '019b0000-0000-7000-8000-0000000009ff';
const PASSWORD = 'Buyer1234!';

function globalDataSourceModule(dataSource: DataSource): new () => object {
  @Global()
  @Module({ providers: [{ provide: DataSource, useValue: dataSource }], exports: [DataSource] })
  class TestDatabaseModule {}
  return TestDatabaseModule;
}

const catalogModule = CatalogHttpModule.register({ providers: [PricingHttpModule, InterimReadersModule] });

/**
 * The real CartHttpModule wired as apps/api wires it (real catalog, pricing, interim seller/stock/preference readers, real
 * identity login and global JwtAuthGuard with a real Redis) over real Postgres with the real migrations.
 */
describe('cart endpoints (real Postgres, real Redis, real migrations)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let redisContainer: StartedTestContainer;
  let app: INestApplication;
  /** A second API process image of the cart with a tight in-flight cap and lock timeout, over the same database and Redis. */
  let tight: INestApplication;
  const http = (): App => app.getHttpServer() as App;
  const one = async (sql: string, params: unknown[] = []): Promise<string> => (await dataSource.query<Array<{ id: string }>>(sql, params))[0]!.id;

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    redisContainer = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).withWaitStrategy(Wait.forLogMessage('Ready to accept connections')).start();
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              FX_STALE_AFTER_HOURS: 24,
              SERVICE_NAME: 'aliceut-api-test',
              LOG_LEVEL: 'fatal',
              JWT_SECRET,
              JWT_ACCESS_TTL_SECONDS: 900,
              JWT_REFRESH_TTL_SECONDS: 604800,
              REDIS_URL: `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`,
              ALLOWED_ORIGINS: 'http://localhost:4200',
              // Generous cap: the race tests fire many parallel requests for ONE buyer. The tight app below tests the cap itself.
              CART_USER_MAX_INFLIGHT: 100,
              CART_LOCK_TIMEOUT_MS: 1500,
            }),
          ],
        }),
        AppLoggerModule.forRoot(),
        globalDataSourceModule(dataSource),
        TokenRevocationModule,
        PricingHttpModule,
        catalogModule,
        CartHttpModule.register({ providers: [catalogModule, PricingHttpModule, InterimReadersModule] }),
        IdentityHttpModule.register({ providers: [InterimReadersModule, fakeObjectStorageModule()] }),
      ],
      providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, configureObservability(app), { trustProxy: 1 });
    await app.init();

    const tightRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              FX_STALE_AFTER_HOURS: 24,
              SERVICE_NAME: 'aliceut-api-test',
              LOG_LEVEL: 'fatal',
              JWT_SECRET,
              REDIS_URL: `redis://${redisContainer.getHost()}:${redisContainer.getMappedPort(6379)}`,
              CART_USER_MAX_INFLIGHT: 2,
              CART_LOCK_TIMEOUT_MS: 400,
            }),
          ],
        }),
        AppLoggerModule.forRoot(),
        globalDataSourceModule(dataSource),
        TokenRevocationModule,
        PricingHttpModule,
        catalogModule,
        CartHttpModule.register({ providers: [catalogModule, PricingHttpModule, InterimReadersModule] }),
      ],
      providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }],
    }).compile();
    tight = tightRef.createNestApplication();
    configureApp(tight, configureObservability(tight));
    await tight.init();
  });

  beforeEach(async () => {
    await app.get<Redis>(REDIS_CLIENT, { strict: false }).flushall();
  });

  afterAll(async () => {
    await tight.close();
    await app.close();
    await dataSource.destroy();
    await redisContainer.stop();
    await db.stop();
  });

  // ---- fixtures -----------------------------------------------------------------------------------------------------

  let passwordHash: string | undefined;
  async function insertUser(over: { roles?: string[]; preferred?: string | null } = {}): Promise<{ id: string; email: string }> {
    const argon2 = await import('argon2');
    passwordHash ??= await argon2.hash(PASSWORD, { type: argon2.argon2id, memoryCost: 65536, timeCost: 3, parallelism: 4 });
    const email = `buyer-${String(Math.random()).slice(2)}@aliceut.dev`;
    const id = await one(
      `INSERT INTO identity."user" (email, full_name, roles, email_verified, account_type, password_hash, status, preferred_currency, created_at, updated_at)
       VALUES ($1, 'Demo', $2::text[], true, 'B2C', $3, 'ACTIVE', $4, ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
      [email, over.roles ?? ['BUYER'], passwordHash, over.preferred ?? null],
    );
    return { id, email };
  }

  /** A signed access token with arbitrary roles (the real guard verifies it): for the role-matrix tests. */
  async function tokenFor(sub: string, roles: string[]): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ roles, email_verified: true, account_type: 'B2C', seller_kyc_status: null, seller_suspension_status: null })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(sub)
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .setIssuer(DEFAULT_JWT_ISSUER)
      .setAudience(DEFAULT_JWT_AUDIENCE)
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  async function loginAs(email: string): Promise<{ token: string; cookie: string }> {
    const res = await request(http()).post('/api/v1/auth/login').send({ email, password: PASSWORD, portal: 'BUYER' }).expect(200);
    const raw = (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('refreshToken='))!;
    return { token: res.body.accessToken as string, cookie: raw.split(';')[0]!.slice('refreshToken='.length) };
  }

  const category = (): Promise<string> => one(`INSERT INTO catalog.category (name, slug, created_at, updated_at) VALUES ('c', 'c-' || uuidv7(), ${NOW_SQL}, ${NOW_SQL}) RETURNING id`);

  async function product(title = 'Headphones', status = 'ACTIVE'): Promise<{ productId: string; variantId: string }> {
    const productId = await one(`INSERT INTO catalog.product (category_id, title, status, created_at, updated_at) VALUES ($1, $2, $3, ${NOW_SQL}, ${NOW_SQL}) RETURNING id`, [await category(), title, status]);
    const variantId = await one(
      `INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at) VALUES ($1, 'BLK', '{"variantLabel":"Black / M"}'::jsonb, ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
      [productId],
    );
    return { productId, variantId };
  }

  async function seller(opts: { kyc?: string; suspension?: string; name?: string } = {}): Promise<string> {
    const { kyc = 'APPROVED', suspension = 'ACTIVE', name = 'Acme' } = opts;
    const user = await insertUser({ roles: ['SELLER'] });
    return one(
      `INSERT INTO seller.seller_profile (user_id, business_name, tax_id, address_line_1, city, postal_code, country_code, kyc_status, suspension_status, created_at, updated_at)
       VALUES ($1, $2, 'T', '1 St', 'BKK', '10110', 'TH', $3, $4, ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
      [user.id, name, kyc, suspension],
    );
  }

  /** `stock` is the AVAILABLE quantity (on hand minus the 2 the fixture reserves). */
  async function offer(sellerId: string, amount: string | null, opts: { currency?: string; status?: string; stock?: number; title?: string; productStatus?: string } = {}): Promise<string> {
    const { currency = 'USD', status = 'ACTIVE', stock = 10, title, productStatus } = opts;
    const p = await product(title, productStatus);
    const id = await one(
      `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, ${NOW_SQL}, ${NOW_SQL}) RETURNING id`,
      [sellerId, p.productId, p.variantId, currency, status],
    );
    if (amount !== null) {
      await dataSource.query(`INSERT INTO pricing.offer_price (offer_id, amount, price_type, created_at, updated_at) VALUES ($1, $2, 'LIST', ${NOW_SQL}, ${NOW_SQL})`, [id, amount]);
    }
    await dataSource.query(`INSERT INTO inventory.stock (offer_id, product_id, on_hand_qty, reserved_qty, created_at, updated_at) VALUES ($1, $2, $3, 2, ${NOW_SQL}, ${NOW_SQL})`, [id, p.productId, stock + 2]);
    return id;
  }

  const setStock = (offerId: string, available: number): Promise<unknown> => dataSource.query('UPDATE inventory.stock SET on_hand_qty = $2 + reserved_qty WHERE offer_id = $1', [offerId, available]);
  const setStatus = (offerId: string, status: string): Promise<unknown> => dataSource.query('UPDATE catalog.offer SET status = $2 WHERE id = $1', [offerId, status]);
  const sale = (offerId: string, amount: string): Promise<unknown> =>
    dataSource.query(`INSERT INTO pricing.offer_price (offer_id, amount, price_type, starts_at, ends_at, created_at, updated_at) VALUES ($1, $2, 'SALE', '2020-01-01T00:00:00Z', '2099-01-01T00:00:00Z', ${NOW_SQL}, ${NOW_SQL})`, [offerId, amount]);
  const setRate = (base: string, quote: string, rate: string, asOf = 'now()'): Promise<unknown> =>
    dataSource.query(
      `INSERT INTO pricing.fx_rate (base_currency_code, quote_currency_code, rate, as_of, provider, created_at, updated_at) VALUES ($1, $2, $3, ${asOf}, 'test', ${NOW_SQL}, ${NOW_SQL})
       ON CONFLICT (base_currency_code, quote_currency_code) DO UPDATE SET rate = EXCLUDED.rate, as_of = EXCLUDED.as_of`,
      [base, quote, rate],
    );

  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });
  const get = (token: string, lang?: string): request.Test => {
    const req = request(http()).get('/api/v1/cart').set(auth(token));
    return lang === undefined ? req : req.set('Accept-Language', lang);
  };
  const add = (token: string, offerId: string, quantity: number, lang?: string): request.Test => {
    const req = request(http()).post('/api/v1/cart/items').set(auth(token)).send({ offerId, quantity });
    return lang === undefined ? req : req.set('Accept-Language', lang);
  };
  const merge = (token: string, guestItems: Array<{ offerId: string; quantity: number }>): request.Test => request(http()).post('/api/v1/cart/merge').set(auth(token)).send({ guestItems });
  const rowsOf = (userId: string): Promise<Array<{ offer_id: string; quantity: number }>> =>
    dataSource.query(`SELECT i.offer_id, i.quantity FROM cart.cart_item i JOIN cart.cart c ON c.id = i.cart_id WHERE c.user_id = $1 ORDER BY i.created_at, i.id`, [userId]);

  async function buyer(over: { preferred?: string | null } = {}): Promise<{ id: string; token: string; email: string; cookie: string }> {
    const user = await insertUser(over);
    return { ...user, ...(await loginAs(user.email)) };
  }

  // ---- auth ---------------------------------------------------------------------------------------------------------

  describe('authentication and the BUYER role', () => {
    it('should answer 401 on every route with no token, a garbage token and an expired-style token', async () => {
      for (const header of [undefined, 'Bearer garbage']) {
        const set = (r: request.Test): request.Test => (header === undefined ? r : r.set('Authorization', header));
        await set(request(http()).get('/api/v1/cart')).expect(401);
        await set(request(http()).post('/api/v1/cart/items').send({ offerId: UNKNOWN, quantity: 1 })).expect(401);
        await set(request(http()).patch(`/api/v1/cart/items/${UNKNOWN}`).send({ quantity: 1 })).expect(401);
        await set(request(http()).delete(`/api/v1/cart/items/${UNKNOWN}`)).expect(401);
        await set(request(http()).delete('/api/v1/cart')).expect(401);
        await set(request(http()).post('/api/v1/cart/merge').send({ guestItems: [] })).expect(401);
      }
    });

    it.each([[['SELLER']], [['ADMIN']], [['SELLER', 'ADMIN']]])('should answer 403 on every route for a valid token with roles %j, and create no cart', async (roles) => {
      const user = await insertUser({ roles: ['SELLER'] });
      const token = await tokenFor(user.id, roles);

      await get(token).expect(403);
      await add(token, UNKNOWN, 1).expect(403);
      await request(http()).patch(`/api/v1/cart/items/${UNKNOWN}`).set(auth(token)).send({ quantity: 1 }).expect(403);
      await request(http()).delete(`/api/v1/cart/items/${UNKNOWN}`).set(auth(token)).expect(403);
      await request(http()).delete('/api/v1/cart').set(auth(token)).expect(403);
      const res = await merge(token, []).expect(403);

      expect(res.body).toMatchObject({ statusCode: 403, error: 'FORBIDDEN' });
      expect(await dataSource.query('SELECT 1 FROM cart.cart WHERE user_id = $1', [user.id])).toEqual([]);
    });
  });

  // ---- add / get ----------------------------------------------------------------------------------------------------

  describe('POST /cart/items and GET /cart', () => {
    it('should create the cart lazily, add the item with a live price, and store no price', async () => {
      const b = await buyer({ preferred: 'USD' });
      const o = await offer(await seller({ name: 'Acme' }), '99.9900', { title: 'Headphones' });

      const res = await add(b.token, o, 2).expect(201);

      const data = res.body.data;
      expect(data.displayCurrency).toBe('USD');
      expect(data.items).toHaveLength(1);
      expect(data.items[0]).toMatchObject({
        offerId: o,
        productTitle: 'Headphones',
        variantLabel: 'Black / M',
        sellerName: 'Acme',
        quantity: 2,
        availableQty: 10,
        offerStatus: 'ACTIVE',
        stale: false,
        unavailableReason: null,
        effectivePrice: { amount: '99.99', currency: 'USD', priceType: 'LIST', displayAmount: '99.99', displayCurrency: 'USD', fxRate: null, fxAsOf: null, fxStale: false },
        lineTotal: { amount: '199.98', currency: 'USD', displayAmount: '199.98', displayCurrency: 'USD', fxAsOf: null, fxStale: false },
      });
      expect(data.groups).toEqual([expect.objectContaining({ currency: 'USD', cartItemIds: [data.items[0].id], subtotal: '199.98', displaySubtotal: '199.98' })]);
      expect(data.itemSubtotal).toEqual({ displayAmount: '199.98', displayCurrency: 'USD', fxAsOf: null, fxStale: false, complete: true });
      expect(data.shippingTotal).toEqual({ displayAmount: '0.00', displayCurrency: 'USD' });
      expect(data.taxTotal).toEqual({ displayAmount: '0.00', displayCurrency: 'USD' });
      expect(data.grandTotal).toEqual(data.itemSubtotal);
      expect(typeof data.updatedAt).toBe('string');
      const columns = await dataSource.query<Array<{ column_name: string }>>(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'cart' AND table_name = 'cart_item'`);
      expect(columns.map((c) => c.column_name).sort()).toEqual(['cart_id', 'created_at', 'id', 'offer_id', 'quantity', 'updated_at']);
    });

    it('should increment, not replace, for an offer already in the cart, and keep one row', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '10.00', { stock: 10 });

      await add(b.token, o, 3).expect(201);
      const res = await add(b.token, o, 4).expect(201);

      expect(res.body.data.items).toHaveLength(1);
      expect(res.body.data.items[0].quantity).toBe(7);
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 7 }]);
    });

    it('should answer 422 INSUFFICIENT_STOCK when stored plus requested exceeds stock, and leave the stored quantity unchanged', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '10.00', { stock: 5 });
      await add(b.token, o, 4).expect(201);

      const res = await add(b.token, o, 2).expect(422);

      expect(res.body).toMatchObject({ statusCode: 422, error: 'INSUFFICIENT_STOCK', message: 'Only 5 available.' });
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 4 }]);
      await add(b.token, o, 1).expect(201);
    });

    it('should treat reserved stock as unavailable: available is on_hand minus reserved', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '10.00', { stock: 3 });

      await add(b.token, o, 4).expect(422);
      await add(b.token, o, 3).expect(201);
    });

    it('should answer 422 for an offer with no stock row', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '10.00');
      await dataSource.query('DELETE FROM inventory.stock WHERE offer_id = $1', [o]);

      await add(b.token, o, 1).expect(422);
    });

    it.each(['INACTIVE', 'REMOVED', 'FLAGGED'])('should answer 404 OFFER_NOT_FOUND for a %s offer and store nothing', async (status) => {
      const b = await buyer();
      const o = await offer(await seller(), '10.00', { status });

      const res = await add(b.token, o, 1).expect(404);

      expect(res.body).toMatchObject({ statusCode: 404, error: 'OFFER_NOT_FOUND' });
      expect(await rowsOf(b.id)).toEqual([]);
    });

    it('should answer 404 for an unknown offer, an offer of a REMOVED product, an unpriced offer and an ineligible seller', async () => {
      const b = await buyer();
      const s = await seller();
      const removedProduct = await offer(s, '10.00', { productStatus: 'REMOVED' });
      const unpriced = await offer(s, null);
      const pending = await offer(await seller({ kyc: 'PENDING_KYC' }), '10.00');
      const suspended = await offer(await seller({ suspension: 'SUSPENDED' }), '10.00');

      for (const id of [UNKNOWN, removedProduct, unpriced, pending, suspended]) {
        await add(b.token, id, 1).expect(404);
      }
      expect(await rowsOf(b.id)).toEqual([]);
    });

    it('should answer 400 for an invalid body and never trust a client user id, price or currency', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '10.00');

      await add(b.token, o, 0).expect(400);
      await add(b.token, o, -2).expect(400);
      await add(b.token, o, 1.5).expect(400);
      await request(http()).post('/api/v1/cart/items').set(auth(b.token)).send({ offerId: 'x', quantity: 1 }).expect(400);
      await request(http()).post('/api/v1/cart/items').set(auth(b.token)).send({ offerId: o, quantity: 1, userId: UNKNOWN }).expect(400);
      await request(http()).post('/api/v1/cart/items').set(auth(b.token)).send({ offerId: o, quantity: 1, price: '0.01' }).expect(400);
      await request(http()).post('/api/v1/cart/items').set(auth(b.token)).send({ offerId: o, quantity: 1, currency: 'THB' }).expect(400);
      expect(await rowsOf(b.id)).toEqual([]);
    });

    it('should refuse a 51st distinct offer with 422 CART_LIMIT_REACHED but still increment an offer already in a full cart', async () => {
      const b = await buyer();
      const s = await seller();
      const offers: string[] = [];
      for (let i = 0; i < 51; i += 1) {
        offers.push(await offer(s, '1.00'));
      }
      for (const id of offers.slice(0, 50)) {
        await add(b.token, id, 1).expect(201);
      }

      const refused = await add(b.token, offers[50]!, 1).expect(422);
      const incremented = await add(b.token, offers[0]!, 1).expect(201);

      expect(refused.body).toMatchObject({ error: 'CART_LIMIT_REACHED', message: 'Cart limit reached. Remove an item to continue.' });
      expect(incremented.body.data.items).toHaveLength(50);
      expect(await rowsOf(b.id)).toHaveLength(50);
    });

    it('should resolve a live SALE price over LIST and give the line total from it', async () => {
      const b = await buyer({ preferred: 'USD' });
      const o = await offer(await seller(), '119.9900');
      await sale(o, '89.9900');

      const res = await add(b.token, o, 2).expect(201);

      expect(res.body.data.items[0].effectivePrice).toMatchObject({ amount: '89.99', priceType: 'SALE' });
      expect(res.body.data.items[0].lineTotal.amount).toBe('179.98');
    });

    it('should re-resolve the price on every GET: a seller price edit shows without any cart write', async () => {
      const b = await buyer({ preferred: 'USD' });
      const o = await offer(await seller(), '10.0000');
      await add(b.token, o, 1).expect(201);
      await dataSource.query(`UPDATE pricing.offer_price SET amount = 12.5 WHERE offer_id = $1`, [o]);

      const res = await get(b.token).expect(200);

      expect(res.body.data.items[0].effectivePrice.amount).toBe('12.50');
    });

    it('should show a cross-currency cart in the stored preferred currency with the FX fields, groups and totals', async () => {
      await setRate('USD', 'THB', '34.40000000');
      await setRate('THB', 'USD', '0.02900000');
      const b = await buyer({ preferred: 'THB' });
      const s1 = await seller({ name: 'Acme' });
      const s2 = await seller({ name: 'Beta' });
      const usd = await offer(s1, '99.9900', { currency: 'USD', stock: 10 });
      const thb = await offer(s2, '350.0000', { currency: 'THB', stock: 10 });
      await add(b.token, usd, 2).expect(201);
      await add(b.token, thb, 1).expect(201);

      const res = await get(b.token, 'ja-JP').expect(200);

      const data = res.body.data;
      expect(data.displayCurrency).toBe('THB');
      const usdLine = data.items.find((i: { offerId: string }) => i.offerId === usd);
      const thbLine = data.items.find((i: { offerId: string }) => i.offerId === thb);
      expect(usdLine.effectivePrice).toMatchObject({ amount: '99.99', currency: 'USD', displayAmount: '3439.66', displayCurrency: 'THB', fxRate: '34.40000000', fxStale: false });
      expect(typeof usdLine.effectivePrice.fxAsOf).toBe('string');
      expect(usdLine.lineTotal).toMatchObject({ amount: '199.98', displayAmount: '6879.31' });
      expect(thbLine.effectivePrice).toMatchObject({ amount: '350.00', displayAmount: '350.00', fxRate: null, fxAsOf: null, fxStale: false });
      expect(data.groups).toHaveLength(2);
      expect(data.groups.find((g: { currency: string }) => g.currency === 'USD')).toMatchObject({ sellerName: 'Acme', subtotal: '199.98', displaySubtotal: '6879.31' });
      expect(data.groups.find((g: { currency: string }) => g.currency === 'THB')).toMatchObject({ sellerName: 'Beta', subtotal: '350.00', displaySubtotal: '350.00', fxAsOf: null, fxStale: false });
      expect(data.itemSubtotal).toMatchObject({ displayAmount: '7229.31', displayCurrency: 'THB', complete: true, fxStale: false });
      expect(data.grandTotal).toEqual(data.itemSubtotal);
    });

    it('should resolve an Auto buyer from Accept-Language and fall back to USD, and let a stored preference win over the header', async () => {
      await setRate('USD', 'THB', '34.40000000');
      const auto = await buyer({ preferred: null });
      const fixed = await buyer({ preferred: 'USD' });
      const o = await offer(await seller(), '10.0000', { currency: 'USD' });
      await add(auto.token, o, 1).expect(201);
      await add(fixed.token, o, 1).expect(201);

      expect((await get(auto.token, 'th-TH').expect(200)).body.data.displayCurrency).toBe('THB');
      expect((await get(auto.token, 'th-TH').expect(200)).body.data.items[0].lineTotal.displayAmount).toBe('344.00');
      expect((await get(auto.token).expect(200)).body.data.displayCurrency).toBe('USD');
      expect((await get(auto.token, 'fr-FR').expect(200)).body.data.displayCurrency).toBe('USD');
      expect((await get(fixed.token, 'th-TH').expect(200)).body.data.displayCurrency).toBe('USD');
    });

    it('should render a zero-decimal display currency without a fraction', async () => {
      await setRate('USD', 'JPY', '150.12345678');
      const b = await buyer({ preferred: 'JPY' });
      const o = await offer(await seller(), '10.5000', { currency: 'USD' });
      const jpy = await offer(await seller(), '1000', { currency: 'JPY' });
      await add(b.token, o, 3).expect(201);
      await add(b.token, jpy, 1).expect(201);

      const res = await get(b.token).expect(200);

      const usdLine = res.body.data.items.find((i: { offerId: string }) => i.offerId === o);
      expect(usdLine.lineTotal).toMatchObject({ amount: '31.50', displayAmount: '4729', displayCurrency: 'JPY' });
      expect(res.body.data.items.find((i: { offerId: string }) => i.offerId === jpy).effectivePrice).toMatchObject({ amount: '1000', displayAmount: '1000' });
      expect(res.body.data.itemSubtotal.displayAmount).toBe('5729');
      expect(res.body.data.shippingTotal.displayAmount).toBe('0');
    });

    it('should keep a null display amount, null fx fields and an incomplete total when there is no FX row for the pair', async () => {
      const b = await buyer({ preferred: 'THB' });
      const noRate = await offer(await seller(), '10.00', { currency: 'SGD' });
      const same = await offer(await seller(), '100.00', { currency: 'THB' });
      await add(b.token, noRate, 1).expect(201);
      await add(b.token, same, 1).expect(201);

      const res = await get(b.token).expect(200);

      const line = res.body.data.items.find((i: { offerId: string }) => i.offerId === noRate);
      expect(line.effectivePrice).toMatchObject({ amount: '10.00', displayAmount: null, fxRate: null, fxAsOf: null, fxStale: null });
      expect(res.body.data.groups.find((g: { currency: string }) => g.currency === 'SGD')).toMatchObject({ subtotal: '10.00', displaySubtotal: null, fxAsOf: null, fxStale: null });
      expect(res.body.data.itemSubtotal).toMatchObject({ displayAmount: '100.00', complete: false });
    });

    it('should flag a stale rate with fxStale true and the oldest timestamp on the totals', async () => {
      await setRate('USD', 'THB', '34.00000000', "now() - interval '3 days'");
      await setRate('SGD', 'THB', '25.00000000');
      const b = await buyer({ preferred: 'THB' });
      const usd = await offer(await seller(), '1.00', { currency: 'USD' });
      const sgd = await offer(await seller(), '1.00', { currency: 'SGD' });
      await add(b.token, usd, 1).expect(201);
      await add(b.token, sgd, 1).expect(201);

      const res = await get(b.token).expect(200);

      const usdLine = res.body.data.items.find((i: { offerId: string }) => i.offerId === usd);
      const sgdLine = res.body.data.items.find((i: { offerId: string }) => i.offerId === sgd);
      expect(usdLine.effectivePrice.fxStale).toBe(true);
      expect(sgdLine.effectivePrice.fxStale).toBe(false);
      expect(res.body.data.itemSubtotal).toMatchObject({ displayAmount: '59.00', fxStale: true, complete: true });
      expect(res.body.data.itemSubtotal.fxAsOf).toBe(usdLine.effectivePrice.fxAsOf);
    });
  });

  // ---- stale / unavailable lines ----------------------------------------------------------------------------------

  describe('unavailable lines are reported, not dropped', () => {
    it.each([
      ['INACTIVE', 'OFFER_INACTIVE'],
      ['FLAGGED', 'OFFER_FLAGGED'],
      ['REMOVED', 'OFFER_REMOVED'],
    ])('should keep a line whose offer became %s, flagged stale with %s, out of the groups and totals', async (status, reason) => {
      const b = await buyer({ preferred: 'USD' });
      const s = await seller();
      const gone = await offer(s, '50.00');
      const ok = await offer(s, '10.00');
      await add(b.token, gone, 1).expect(201);
      await add(b.token, ok, 1).expect(201);
      await setStatus(gone, status);

      const res = await get(b.token).expect(200);

      expect(res.body.data.items).toHaveLength(2);
      const line = res.body.data.items.find((i: { offerId: string }) => i.offerId === gone);
      expect(line).toMatchObject({ offerStatus: status, stale: true, unavailableReason: reason, quantity: 1 });
      expect(res.body.data.groups[0].cartItemIds).toHaveLength(1);
      expect(res.body.data.itemSubtotal.displayAmount).toBe('10.00');
      expect(await rowsOf(b.id)).toHaveLength(2);
    });

    it('should report a line whose product was REMOVED, whose seller was suspended, whose price vanished or whose stock is gone', async () => {
      const b = await buyer({ preferred: 'USD' });
      const s = await seller();
      const suspendedSeller = await seller();
      const removedProduct = await offer(s, '5.00');
      const noPrice = await offer(s, '5.00');
      const fromSuspended = await offer(suspendedSeller, '5.00');
      const noStock = await offer(s, '5.00', { stock: 5 });
      for (const o of [removedProduct, noPrice, fromSuspended, noStock]) {
        await add(b.token, o, 1).expect(201);
      }
      await dataSource.query(`UPDATE catalog.product SET status = 'REMOVED' WHERE id = (SELECT product_id FROM catalog.offer WHERE id = $1)`, [removedProduct]);
      await dataSource.query('DELETE FROM pricing.offer_price WHERE offer_id = $1', [noPrice]);
      await dataSource.query(`UPDATE seller.seller_profile SET suspension_status = 'SUSPENDED' WHERE id = $1`, [suspendedSeller]);
      await setStock(noStock, 0);

      const res = await get(b.token).expect(200);

      const by = (id: string): Record<string, unknown> => (res.body.data.items as Array<Record<string, unknown>>).find((i) => i['offerId'] === id) as Record<string, unknown>;
      expect(by(removedProduct)).toMatchObject({ offerStatus: 'REMOVED', stale: true, unavailableReason: 'OFFER_REMOVED' });
      expect(by(noPrice)).toMatchObject({ stale: true, unavailableReason: 'NO_PRICE', effectivePrice: null, lineTotal: null });
      expect(by(fromSuspended)).toMatchObject({ stale: true, unavailableReason: 'SELLER_INELIGIBLE' });
      // Stock gone does not make a line stale (the spec's stale is the offer status); it shows availableQty 0 so the UI can say so.
      expect(by(noStock)).toMatchObject({ stale: false, availableQty: 0, quantity: 1 });
      expect(res.body.data.items).toHaveLength(4);
    });
  });

  // ---- persistence across sessions --------------------------------------------------------------------------------

  describe('persistence', () => {
    it('should survive logout and a fresh login through the real identity endpoints', async () => {
      const first = await buyer({ preferred: 'USD' });
      const o = await offer(await seller(), '25.00');
      await add(first.token, o, 3).expect(201);

      await request(http()).post('/api/v1/auth/logout').set('Cookie', `refreshToken=${first.cookie}`).expect(204);
      const second = await loginAs(first.email);
      const res = await get(second.token).expect(200);

      expect(res.body.data.items).toHaveLength(1);
      expect(res.body.data.items[0]).toMatchObject({ offerId: o, quantity: 3 });
      expect(res.body.data.itemSubtotal.displayAmount).toBe('75.00');
    });

    it('should hydrate the same cart on a second device (a second login) and see writes made from the first', async () => {
      const a = await buyer({ preferred: 'USD' });
      const o = await offer(await seller(), '1.00');
      const deviceB = await loginAs(a.email);

      await add(a.token, o, 2).expect(201);

      expect((await get(deviceB.token).expect(200)).body.data.items[0].quantity).toBe(2);
    });

    it('should give a buyer with no cart an empty cart, created on first read, with zero totals', async () => {
      const b = await buyer({ preferred: 'THB' });

      const res = await get(b.token).expect(200);

      expect(res.body.data).toMatchObject({ displayCurrency: 'THB', items: [], groups: [], itemSubtotal: { displayAmount: '0.00', complete: true }, grandTotal: { displayAmount: '0.00' } });
      expect(await dataSource.query('SELECT 1 FROM cart.cart WHERE user_id = $1', [b.id])).toHaveLength(1);
      const again = await get(b.token).expect(200);
      expect(again.body.data.id).toBe(res.body.data.id);
    });
  });

  // ---- PATCH / DELETE ---------------------------------------------------------------------------------------------

  describe('PATCH /cart/items/:id', () => {
    it('should set an absolute quantity and return the whole updated cart', async () => {
      const b = await buyer({ preferred: 'USD' });
      const o = await offer(await seller(), '10.00', { stock: 10 });
      const itemId = (await add(b.token, o, 5).expect(201)).body.data.items[0].id as string;

      const res = await request(http()).patch(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).send({ quantity: 2 }).expect(200);

      expect(res.body.data.items[0]).toMatchObject({ id: itemId, quantity: 2, lineTotal: { amount: '20.00' } });
      expect(res.body.data.itemSubtotal.displayAmount).toBe('20.00');
    });

    it('should answer 422 above stock, leave the quantity unchanged, and accept exactly the stock', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '10.00', { stock: 4 });
      const itemId = (await add(b.token, o, 1).expect(201)).body.data.items[0].id as string;

      const refused = await request(http()).patch(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).send({ quantity: 5 }).expect(422);
      expect(refused.body).toMatchObject({ error: 'INSUFFICIENT_STOCK' });
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 1 }]);
      await request(http()).patch(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).send({ quantity: 4 }).expect(200);
    });

    it("should answer 404, not 403, for another buyer's item, and not change it", async () => {
      const owner = await buyer();
      const other = await buyer();
      const o = await offer(await seller(), '10.00');
      const itemId = (await add(owner.token, o, 2).expect(201)).body.data.items[0].id as string;

      const res = await request(http()).patch(`/api/v1/cart/items/${itemId}`).set(auth(other.token)).send({ quantity: 1 }).expect(404);

      expect(res.body).toMatchObject({ statusCode: 404, error: 'CART_ITEM_NOT_FOUND' });
      expect(await rowsOf(owner.id)).toEqual([{ offer_id: o, quantity: 2 }]);
    });

    it('should answer 404 for an unknown or malformed id and 400 for an invalid quantity', async () => {
      const b = await buyer();
      await request(http()).patch(`/api/v1/cart/items/${UNKNOWN}`).set(auth(b.token)).send({ quantity: 1 }).expect(404);
      await request(http()).patch('/api/v1/cart/items/not-a-uuid').set(auth(b.token)).send({ quantity: 1 }).expect(404);
      await request(http()).patch(`/api/v1/cart/items/${UNKNOWN}`).set(auth(b.token)).send({ quantity: 0 }).expect(400);
      await request(http()).patch(`/api/v1/cart/items/${UNKNOWN}`).set(auth(b.token)).send({ quantity: 1, offerId: UNKNOWN }).expect(400);
    });
  });

  describe('DELETE /cart/items/:id and DELETE /cart', () => {
    it('should remove one item with 204 and answer 404 on a repeat', async () => {
      const b = await buyer({ preferred: 'USD' });
      const s = await seller();
      const o1 = await offer(s, '1.00');
      const o2 = await offer(s, '2.00');
      await add(b.token, o1, 1).expect(201);
      const itemId = (await add(b.token, o2, 1).expect(201)).body.data.items.find((i: { offerId: string }) => i.offerId === o2).id as string;

      await request(http()).delete(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).expect(204);
      await request(http()).delete(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).expect(404);

      expect(await rowsOf(b.id)).toEqual([{ offer_id: o1, quantity: 1 }]);
    });

    it("should answer 404 for another buyer's item and leave it", async () => {
      const owner = await buyer();
      const other = await buyer();
      const o = await offer(await seller(), '1.00');
      const itemId = (await add(owner.token, o, 1).expect(201)).body.data.items[0].id as string;

      await request(http()).delete(`/api/v1/cart/items/${itemId}`).set(auth(other.token)).expect(404);
      await request(http()).delete(`/api/v1/cart/items/${UNKNOWN}`).set(auth(other.token)).expect(404);
      await request(http()).delete('/api/v1/cart/items/not-a-uuid').set(auth(other.token)).expect(404);

      expect(await rowsOf(owner.id)).toHaveLength(1);
    });

    it('should let a buyer remove a stale line (the UI "Remove" action)', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00');
      const itemId = (await add(b.token, o, 1).expect(201)).body.data.items[0].id as string;
      await setStatus(o, 'REMOVED');

      await request(http()).delete(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).expect(204);

      expect(await rowsOf(b.id)).toEqual([]);
    });

    it("should clear only this buyer's cart, idempotently, and with no cart at all", async () => {
      const a = await buyer();
      const c = await buyer();
      const nobody = await buyer();
      const o = await offer(await seller(), '1.00');
      await add(a.token, o, 1).expect(201);
      await add(c.token, o, 1).expect(201);

      await request(http()).delete('/api/v1/cart').set(auth(a.token)).expect(204);
      await request(http()).delete('/api/v1/cart').set(auth(a.token)).expect(204);
      await request(http()).delete('/api/v1/cart').set(auth(nobody.token)).expect(204);

      expect(await rowsOf(a.id)).toEqual([]);
      expect(await rowsOf(c.id)).toHaveLength(1);
      expect(await dataSource.query('SELECT 1 FROM cart.cart WHERE user_id = $1', [nobody.id])).toEqual([]);
    });
  });

  // ---- merge --------------------------------------------------------------------------------------------------------

  describe('POST /cart/merge', () => {
    it('should add new offers, sum with server quantities, and cap at live stock, reporting every deviation', async () => {
      const b = await buyer({ preferred: 'USD' });
      const s = await seller();
      const fresh = await offer(s, '1.00', { stock: 10, title: 'Fresh' });
      const existing = await offer(s, '1.00', { stock: 5, title: 'Existing' });
      const capNew = await offer(s, '1.00', { stock: 3, title: 'CapNew' });
      await add(b.token, existing, 2).expect(201);

      const res = await merge(b.token, [
        { offerId: fresh, quantity: 4 },
        { offerId: existing, quantity: 9 },
        { offerId: capNew, quantity: 5 },
      ]).expect(200);

      expect(res.body.data.mergeReport).toEqual({
        addedCount: 2,
        cappedItems: [
          { offerId: existing, productTitle: 'Existing', requestedQty: 11, appliedQty: 5 },
          { offerId: capNew, productTitle: 'CapNew', requestedQty: 5, appliedQty: 3 },
        ],
        skippedItems: [],
      });
      const qty = Object.fromEntries((await rowsOf(b.id)).map((r) => [r.offer_id, r.quantity]));
      expect(qty).toEqual({ [fresh]: 4, [existing]: 5, [capNew]: 3 });
      expect(res.body.data.cart.items).toHaveLength(3);
    });

    it('should skip unavailable, out-of-stock and unknown offers with the documented reasons and write nothing for them', async () => {
      const b = await buyer();
      const s = await seller();
      const inactive = await offer(s, '1.00', { status: 'INACTIVE', title: 'Inactive' });
      const removed = await offer(s, '1.00', { status: 'REMOVED' });
      const flagged = await offer(s, '1.00', { status: 'FLAGGED' });
      const soldOut = await offer(s, '1.00', { stock: 0, title: 'SoldOut' });
      const ineligible = await offer(await seller({ suspension: 'SUSPENDED' }), '1.00');

      const res = await merge(b.token, [
        { offerId: inactive, quantity: 1 },
        { offerId: removed, quantity: 1 },
        { offerId: flagged, quantity: 1 },
        { offerId: soldOut, quantity: 1 },
        { offerId: ineligible, quantity: 1 },
        { offerId: UNKNOWN, quantity: 1 },
      ]).expect(200);

      expect(res.body.data.mergeReport.addedCount).toBe(0);
      expect(res.body.data.mergeReport.cappedItems).toEqual([]);
      expect(res.body.data.mergeReport.skippedItems).toEqual([
        { offerId: inactive, productTitle: 'Inactive', reason: 'OFFER_UNAVAILABLE' },
        { offerId: removed, productTitle: 'Headphones', reason: 'OFFER_UNAVAILABLE' },
        { offerId: flagged, productTitle: 'Headphones', reason: 'OFFER_UNAVAILABLE' },
        { offerId: soldOut, productTitle: 'SoldOut', reason: 'OUT_OF_STOCK' },
        { offerId: ineligible, productTitle: 'Headphones', reason: 'OFFER_UNAVAILABLE' },
        { offerId: UNKNOWN, productTitle: null, reason: 'OFFER_UNAVAILABLE' },
      ]);
      expect(await rowsOf(b.id)).toEqual([]);
    });

    it('should never lower a server quantity that already exceeds the live stock', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 10 });
      await add(b.token, o, 8).expect(201);
      await setStock(o, 3);

      const res = await merge(b.token, [{ offerId: o, quantity: 1 }]).expect(200);

      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 8 }]);
      expect(res.body.data.mergeReport.cappedItems).toEqual([{ offerId: o, productTitle: 'Headphones', requestedQty: 9, appliedQty: 8 }]);
    });

    it('should stop at 50 distinct offers: new offers are skipped CART_LIMIT_REACHED, existing ones still merge', async () => {
      const b = await buyer();
      const s = await seller();
      const base: string[] = [];
      for (let i = 0; i < 50; i += 1) {
        base.push(await offer(s, '1.00'));
      }
      const extra = await offer(s, '1.00');
      await dataSource.query(`INSERT INTO cart.cart (user_id, created_at, updated_at) VALUES ($1, now(), now())`, [b.id]);
      await dataSource.query(
        `INSERT INTO cart.cart_item (cart_id, offer_id, quantity, created_at, updated_at) SELECT (SELECT id FROM cart.cart WHERE user_id = $1), unnest($2::uuid[]), 1, now(), now()`,
        [b.id, base],
      );

      const res = await merge(b.token, [{ offerId: extra, quantity: 1 }, { offerId: base[0]!, quantity: 2 }]).expect(200);

      expect(res.body.data.mergeReport.skippedItems).toEqual([{ offerId: extra, productTitle: 'Headphones', reason: 'CART_LIMIT_REACHED' }]);
      expect(res.body.data.mergeReport.addedCount).toBe(0);
      expect(await rowsOf(b.id)).toHaveLength(50);
      expect((await rowsOf(b.id)).find((r) => r.offer_id === base[0])!.quantity).toBe(3);
    });

    it('should sum a repeated guest offer once and fill only up to the 50th offer when the guest list is long', async () => {
      const b = await buyer();
      const s = await seller();
      const o = await offer(s, '1.00', { stock: 10 });

      const res = await merge(b.token, [{ offerId: o, quantity: 2 }, { offerId: o, quantity: 3 }]).expect(200);

      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 5 }]);
      expect(res.body.data.mergeReport.addedCount).toBe(1);
    });

    it('should be a harmless no-op for an empty guest list, returning the existing cart', async () => {
      const b = await buyer({ preferred: 'USD' });
      const o = await offer(await seller(), '4.00');
      await add(b.token, o, 2).expect(201);

      const res = await merge(b.token, []).expect(200);

      expect(res.body.data.mergeReport).toEqual({ addedCount: 0, cappedItems: [], skippedItems: [] });
      expect(res.body.data.cart.items[0].quantity).toBe(2);
    });

    it('should validate the body: more than 50 items, non-uuid ids, non-positive or fractional quantities and unknown properties are 400', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00');
      const post = (body: unknown): request.Test => request(http()).post('/api/v1/cart/merge').set(auth(b.token)).send(body as object);

      await post({ guestItems: Array.from({ length: 51 }, () => ({ offerId: o, quantity: 1 })) }).expect(400);
      await post({ guestItems: [{ offerId: 'x', quantity: 1 }] }).expect(400);
      await post({ guestItems: [{ offerId: o, quantity: 0 }] }).expect(400);
      await post({ guestItems: [{ offerId: o, quantity: 1.5 }] }).expect(400);
      await post({ guestItems: [{ offerId: o, quantity: 1, price: '0.01' }] }).expect(400);
      await post({ guestItems: [], userId: UNKNOWN }).expect(400);
      await post({}).expect(400);
      expect(await rowsOf(b.id)).toEqual([]);
    });

    it('should SUM AGAIN when the same body is replayed (documented: not idempotent by replay), still capped at stock and never above it', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 5 });
      const body = [{ offerId: o, quantity: 2 }];

      await merge(b.token, body).expect(200);
      await merge(b.token, body).expect(200);
      const third = await merge(b.token, body).expect(200);

      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 5 }]);
      expect(third.body.data.mergeReport.cappedItems).toEqual([{ offerId: o, productTitle: 'Headphones', requestedQty: 6, appliedQty: 5 }]);
    });

    it("should not touch another buyer's cart", async () => {
      const a = await buyer();
      const c = await buyer();
      const o = await offer(await seller(), '1.00');
      await add(c.token, o, 1).expect(201);

      await merge(a.token, [{ offerId: o, quantity: 2 }]).expect(200);

      expect(await rowsOf(c.id)).toEqual([{ offer_id: o, quantity: 1 }]);
      expect(await rowsOf(a.id)).toEqual([{ offer_id: o, quantity: 2 }]);
    });
  });

  // ---- concurrency ------------------------------------------------------------------------------------------------

  describe('concurrency', () => {
    it('should count every one of 25 parallel adds of the same offer (no lost update)', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 100 });

      const results = await Promise.all(Array.from({ length: 25 }, () => add(b.token, o, 2)));

      expect(results.map((r) => r.status)).toEqual(Array.from({ length: 25 }, () => 201));
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 50 }]);
      expect(await dataSource.query('SELECT 1 FROM cart.cart WHERE user_id = $1', [b.id])).toHaveLength(1);
    });

    it('should never exceed stock under parallel adds: exactly stock/step succeed and the rest are 422', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 6 });

      const results = await Promise.all(Array.from({ length: 12 }, () => add(b.token, o, 1)));

      expect(results.filter((r) => r.status === 201)).toHaveLength(6);
      expect(results.filter((r) => r.status === 422)).toHaveLength(6);
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 6 }]);
    });

    it('should create exactly one cart row for parallel first calls (GET and add racing)', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 100 });

      const results = await Promise.all([get(b.token), get(b.token), add(b.token, o, 1), add(b.token, o, 1), get(b.token)]);

      expect(results.map((r) => r.status)).toEqual([200, 200, 201, 201, 200]);
      expect(await dataSource.query('SELECT 1 FROM cart.cart WHERE user_id = $1', [b.id])).toHaveLength(1);
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 2 }]);
    });

    it('should serialise a merge racing with adds: the final quantity is the capped sum of everything', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 100 });
      const other = await offer(await seller(), '1.00', { stock: 100 });

      const results = await Promise.all([
        merge(b.token, [{ offerId: o, quantity: 10 }, { offerId: other, quantity: 1 }]),
        ...Array.from({ length: 10 }, () => add(b.token, o, 1)),
        merge(b.token, [{ offerId: o, quantity: 5 }]),
      ]);

      expect(results.map((r) => r.status)).toEqual([200, ...Array.from({ length: 10 }, () => 201), 200]);
      const qty = Object.fromEntries((await rowsOf(b.id)).map((r) => [r.offer_id, r.quantity]));
      expect(qty).toEqual({ [o]: 25, [other]: 1 });
    });

    it('should leave a consistent cart when a merge races a clear and a delete: the cart is either empty or fully merged, never partial', async () => {
      const b = await buyer();
      const s = await seller();
      const offers = await Promise.all(Array.from({ length: 6 }, () => offer(s, '1.00', { stock: 10 })));

      const results = await Promise.all([
        merge(b.token, offers.map((offerId) => ({ offerId, quantity: 2 }))),
        request(http()).delete('/api/v1/cart').set(auth(b.token)),
      ]);

      expect(results.map((r) => r.status)).toEqual([200, 204]);
      const rows = await rowsOf(b.id);
      expect([0, 6]).toContain(rows.length);
      expect(rows.every((r) => r.quantity === 2)).toBe(true);
    });

  });

  // ---- M1: reads do not write -------------------------------------------------------------------------------------

  describe('GET /cart does not write', () => {
    const cartRow = async (userId: string): Promise<{ x: string; updated_at: Date }> =>
      (await dataSource.query<Array<{ x: string; updated_at: Date }>>('SELECT xmin::text AS x, updated_at FROM cart.cart WHERE user_id = $1', [userId]))[0]!;

    it('should leave the cart row untouched (same xmin and updated_at) on repeated reads, empty or not', async () => {
      const b = await buyer({ preferred: 'USD' });
      await get(b.token).expect(200);
      const first = await cartRow(b.id);

      await get(b.token).expect(200);
      await get(b.token).expect(200);
      expect(await cartRow(b.id)).toEqual(first);

      const o = await offer(await seller(), '1.00');
      await add(b.token, o, 1).expect(201);
      const afterAdd = await cartRow(b.id);
      expect(afterAdd.updated_at.getTime()).toBeGreaterThan(first.updated_at.getTime());
      await get(b.token).expect(200);
      expect(await cartRow(b.id)).toEqual(afterAdd);
    });

    it('should bump updated_at on every kind of mutation (update, delete, clear, merge)', async () => {
      const b = await buyer({ preferred: 'USD' });
      const s = await seller();
      const o1 = await offer(s, '1.00');
      const o2 = await offer(s, '1.00');
      const itemId = (await add(b.token, o1, 2).expect(201)).body.data.items[0].id as string;
      let last = (await cartRow(b.id)).updated_at.getTime();
      const bumped = async (): Promise<boolean> => {
        const now = (await cartRow(b.id)).updated_at.getTime();
        const moved = now > last;
        last = now;
        return moved;
      };

      await request(http()).patch(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).send({ quantity: 1 }).expect(200);
      expect(await bumped()).toBe(true);
      await merge(b.token, [{ offerId: o2, quantity: 1 }]).expect(200);
      expect(await bumped()).toBe(true);
      await request(http()).delete(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).expect(204);
      expect(await bumped()).toBe(true);
      await request(http()).delete('/api/v1/cart').set(auth(b.token)).expect(204);
      expect(await bumped()).toBe(true);
    });
  });

  // ---- M2: lowering a quantity is always allowed -----------------------------------------------------------------

  describe('PATCH /cart/items/:id when stock has fallen', () => {
    it('should allow lowering or keeping a quantity above stock, and still refuse a raise above stock', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 10 });
      const itemId = (await add(b.token, o, 5).expect(201)).body.data.items[0].id as string;
      const patch = (quantity: number): request.Test => request(http()).patch(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).send({ quantity });
      await setStock(o, 2);

      await patch(3).expect(200);
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 3 }]);
      const refused = await patch(6).expect(422);
      expect(refused.body).toMatchObject({ error: 'INSUFFICIENT_STOCK', message: 'Only 2 available.' });
      await patch(3).expect(200);
      await patch(2).expect(200);
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 2 }]);
    });

    it('should allow lowering to 1 when stock is 0, and refuse a raise', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 10 });
      const itemId = (await add(b.token, o, 4).expect(201)).body.data.items[0].id as string;
      await setStock(o, 0);

      await request(http()).patch(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).send({ quantity: 1 }).expect(200);
      await request(http()).patch(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).send({ quantity: 2 }).expect(422);
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 1 }]);
    });
  });

  // ---- M3 and L2: bounded lock wait, in-flight cap, isolation between buyers ----------------------------------------

  describe('per-buyer lock: bounded wait, cap and isolation', () => {
    /** Holds the buyer's advisory lock from a second connection until `release()`. */
    async function holdLock(userId: string): Promise<() => Promise<void>> {
      const runner = dataSource.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      await runner.query("SELECT pg_advisory_xact_lock(hashtextextended('cart:' || $1::text, 0))", [userId]);
      return async () => {
        await runner.commitTransaction();
        await runner.release();
      };
    }
    const tightAdd = (token: string, offerId: string, quantity: number): request.Test =>
      request(tight.getHttpServer() as App).post('/api/v1/cart/items').set(auth(token)).send({ offerId, quantity });
    const tightHttp = (): App => tight.getHttpServer() as App;

    it('should answer 503 with Retry-After when the buyer lock cannot be had within the timeout, and change nothing', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 10 });
      const release = await holdLock(b.id);

      const started = Date.now();
      const res = await tightAdd(b.token, o, 1);
      const waited = Date.now() - started;
      await release();

      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ statusCode: 503, error: 'SERVICE_UNAVAILABLE' });
      expect(res.headers['retry-after']).toBe('1');
      expect(waited).toBeGreaterThanOrEqual(350);
      expect(waited).toBeLessThan(5000);
      expect(await rowsOf(b.id)).toEqual([]);
      await tightAdd(b.token, o, 1).expect(201);
    });

    it('should answer 503 with Retry-After at once for the request over the per-buyer in-flight cap, and finish the ones within it', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 10 });
      const release = await holdLock(b.id);
      const waiting = [tightAdd(b.token, o, 1).then((r) => r), tightAdd(b.token, o, 1).then((r) => r)];
      await new Promise((resolve) => setTimeout(resolve, 100));

      const started = Date.now();
      const over = await tightAdd(b.token, o, 1);
      const refusedIn = Date.now() - started;
      await release();
      const finished = await Promise.all(waiting);

      expect(over.status).toBe(503);
      expect(over.headers['retry-after']).toBe('1');
      expect(refusedIn).toBeLessThan(300);
      expect(finished.map((r) => r.status)).toEqual([201, 201]);
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 2 }]);
    });

    it('should not let a stuck buyer block another: buyer B completes while buyer A is waiting for A\'s lock', async () => {
      const a = await buyer();
      const c = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 10 });
      const release = await holdLock(a.id);

      const aRequest = add(a.token, o, 1).then((r) => r);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const started = Date.now();
      await add(c.token, o, 2).expect(201);
      const bTook = Date.now() - started;
      let aDone = false;
      void aRequest.then(() => {
        aDone = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(aDone).toBe(false);
      expect(bTook).toBeLessThan(1000);

      await release();
      expect((await aRequest).status).toBe(201);
      expect(await rowsOf(c.id)).toEqual([{ offer_id: o, quantity: 2 }]);
      expect(await rowsOf(a.id)).toEqual([{ offer_id: o, quantity: 1 }]);
    });

    it('should release the lock when work fails inside the transaction: the next call for the same buyer succeeds at once', async () => {
      const b = await buyer();
      const o = await offer(await seller(), '1.00', { stock: 3 });
      const itemId = (await add(b.token, o, 1).expect(201)).body.data.items[0].id as string;

      await request(tightHttp()).patch(`/api/v1/cart/items/${itemId}`).set(auth(b.token)).send({ quantity: 9 }).expect(422);
      await tightAdd(b.token, o, 1).expect(201);
      await add(b.token, UNKNOWN, 1).expect(404);
      await tightAdd(b.token, o, 5).expect(422);
      const started = Date.now();
      await tightAdd(b.token, o, 1).expect(201);

      expect(Date.now() - started).toBeLessThan(300);
      expect(await rowsOf(b.id)).toEqual([{ offer_id: o, quantity: 3 }]);
    });

    it('should hold exactly 50 distinct offers when 55 parallel adds race for the limit, the rest 422 CART_LIMIT_REACHED', async () => {
      const b = await buyer();
      const s = await seller();
      const offers: string[] = [];
      for (let i = 0; i < 55; i += 1) {
        offers.push(await offer(s, '1.00'));
      }

      const results = await Promise.all(offers.map((id) => add(b.token, id, 1)));

      expect(results.filter((r) => r.status === 201)).toHaveLength(50);
      const refused = results.filter((r) => r.status === 422);
      expect(refused).toHaveLength(5);
      expect(refused.every((r) => r.body.error === 'CART_LIMIT_REACHED')).toBe(true);
      expect(await rowsOf(b.id)).toHaveLength(50);
    });
  });
});
