import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Type } from 'avsc';

import { fitsScale, isSeedCurrency, listAmountFor, MINOR_UNIT_SCALE, saleAmountFor, V1_CURRENCIES, wireAmount } from './currency';
import { inventoryChangedEvent, offerChangedEvent, productChangedEvent, sellerProfileChangedEvent } from './events';
import { loadAccounts, loadFixture, SeedFixtureError, validateFixture } from './fixture';
import { assertAdminAllowed, assertDevEnvironment, SeedRefusedError } from './guard';
import { seedId } from './ids';
import { parseSeedArgs } from './main';
import { buildPlan, sellerProfileId } from './plan';
import { mulberry32, pickPercent } from './prng';

const AVRO_DIR = join(__dirname, '..', '..', '..', 'libs', 'contracts', 'avro');

function payloadType(topic: string): Type {
  const schema = JSON.parse(readFileSync(join(AVRO_DIR, `${topic}.avsc`), 'utf8')) as Record<string, unknown>;
  const envelope = Type.forSchema(schema as never) as Type & { fields: Array<{ name: string; type: Type }> };
  return envelope.fields.find((field) => field.name === 'payload')!.type;
}

describe('seedId', () => {
  it('should return the same UUID for the same key and a different one for another key', () => {
    expect(seedId('product:curated:001')).toBe(seedId('product:curated:001'));
    expect(seedId('product:curated:001')).not.toBe(seedId('product:curated:002'));
    expect(seedId('x')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('should reject an empty key', () => {
    expect(() => seedId('  ')).toThrow(TypeError);
  });
});

describe('PRNG', () => {
  it('should repeat the same sequence for the same seed', () => {
    const a = mulberry32(7);
    const b = mulberry32(7);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  it('should pick exactly 10 percent, identically on every call and for any input order', () => {
    const keys = Array.from({ length: 120 }, (_v, i) => `offer-${i}`);
    const first = pickPercent(keys, 10, 215);
    expect(first.size).toBe(12);
    expect([...pickPercent(keys, 10, 215)].sort()).toEqual([...first].sort());
    expect([...pickPercent([...keys].reverse(), 10, 215)].sort()).toEqual([...first].sort());
  });

  it('should pick a different subset for a different seed', () => {
    const keys = Array.from({ length: 100 }, (_v, i) => `k${i}`);
    expect([...pickPercent(keys, 10, 1)].sort()).not.toEqual([...pickPercent(keys, 10, 2)].sort());
  });
});

describe('currency scale', () => {
  it.each([
    ['89.99', 'USD', '89.9900', '89.99'],
    ['89.99', 'THB', '3240.0000', '3240.00'],
    ['89.99', 'JPY', '13500.0000', '13500'],
    ['89.99', 'SGD', '121.4900', '121.49'],
  ] as const)('should price %s USD as %s in %s at the currency scale', (usd, currency, storage, wire) => {
    expect(listAmountFor(usd, currency)).toBe(storage);
    expect(wireAmount(storage, currency)).toBe(wire);
    expect(fitsScale(storage, currency)).toBe(true);
  });

  it('should never give JPY a fractional yen and keep every SALE below its LIST', () => {
    for (const usd of ['0.99', '14.99', '749.00']) {
      for (const currency of V1_CURRENCIES) {
        const list = listAmountFor(usd, currency);
        const sale = saleAmountFor(list, currency);
        expect(fitsScale(list, currency) && fitsScale(sale, currency)).toBe(true);
        expect(Number(sale)).toBeLessThan(Number(list));
      }
    }
    expect(MINOR_UNIT_SCALE.JPY).toBe(0);
  });

  it('should recognise only the four V1 currencies', () => {
    expect(isSeedCurrency('EUR')).toBe(false);
    expect(V1_CURRENCIES.every(isSeedCurrency)).toBe(true);
  });
});

describe('fixture', () => {
  const fixture = loadFixture();
  const accounts = loadAccounts();

  it('should hold exactly 100 products across at least 6 top-level categories', () => {
    expect(() => validateFixture(fixture, accounts)).not.toThrow();
    expect(fixture.products).toHaveLength(100);
    expect(new Set(fixture.products.map((p) => p.category[0])).size).toBeGreaterThanOrEqual(6);
    for (const top of ['electronics', 'books', 'home', 'apparel', 'kitchen', 'sports']) {
      expect(fixture.categories.map((c) => c.slug)).toContain(top);
    }
  });

  it('should reject a fixture with 99 products', () => {
    expect(() => validateFixture({ ...fixture, products: fixture.products.slice(1) }, accounts)).toThrow(SeedFixtureError);
  });

  it('should reject a JSON-number price', () => {
    const bad = { ...fixture, products: fixture.products.map((p, i) => (i === 0 ? { ...p, price_usd: 9.99 as unknown as string } : p)) };
    expect(() => validateFixture(bad, accounts)).toThrow(/decimal string/);
  });

  it('should seed at least 3 sellers covering USD, THB, JPY and SGD, and the four demo accounts', () => {
    expect(accounts.sellers.length).toBeGreaterThanOrEqual(3);
    expect(new Set(accounts.sellers.map((s) => s.native_currency))).toEqual(new Set(['USD', 'THB', 'JPY', 'SGD']));
    const business = accounts.accounts.find((a) => a.email === 'business@aliceut.dev');
    expect(business).toMatchObject({ account_type: 'B2B', roles: ['BUYER'] });
    expect(business?.business_name).toBeTruthy();
    expect(accounts.accounts.find((a) => a.email === 'seller@aliceut.dev')?.roles).toEqual(['SELLER']);
    expect(accounts.accounts.find((a) => a.email === 'admin@aliceut.dev')?.roles).toEqual(['ADMIN']);
  });
});

describe('plan', () => {
  const fixture = loadFixture();
  const accounts = loadAccounts();
  const plan = buildPlan(fixture, accounts);

  it('should be identical on every run', () => {
    expect(buildPlan(fixture, accounts)).toEqual(plan);
  });

  it('should give every product at least one offer, with a variant of that product and a LIST price', () => {
    for (const product of plan.products) {
      const offers = plan.offers.filter((o) => o.productRef === product.sourceReference);
      expect(offers.length).toBeGreaterThanOrEqual(1);
      for (const offer of offers) {
        expect(product.variants.map((v) => v.id)).toContain(offer.variantId);
        expect(offer.prices.filter((p) => p.priceType === 'LIST')).toHaveLength(1);
      }
    }
  });

  it('should carry variantLabel in every variant attributes and only object keys as images', () => {
    for (const product of plan.products) {
      for (const variant of product.variants) {
        expect(variant.attributes['variantLabel']).toBe(variant.label);
      }
      for (const image of product.images) {
        expect(image.storageKey).toMatch(/^products\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.jpg$/);
      }
    }
  });

  it('should put a SALE price on about 10 percent of offers and never a B2B_TIER', () => {
    const types = new Set(plan.offers.flatMap((o) => o.prices.map((p) => p.priceType)));
    expect([...types].sort()).toEqual(['LIST', 'SALE']);
    const withSale = plan.offers.filter((o) => o.prices.some((p) => p.priceType === 'SALE')).length;
    expect(withSale).toBe(Math.round(plan.offers.length / 10));
  });

  it('should use every V1 currency and price at the currency scale', () => {
    expect(new Set(plan.offers.map((o) => o.currency))).toEqual(new Set(['USD', 'THB', 'JPY', 'SGD']));
    for (const offer of plan.offers) {
      for (const price of offer.prices) {
        expect(fitsScale(price.amount, offer.currency)).toBe(true);
      }
    }
  });

  it('should satisfy the Avro schemas for every event it would write', () => {
    const profile = (key: string): string => sellerProfileId(key);
    const sellerByKey = new Map(accounts.sellers.map((s) => [s.key, s]));
    const events = [
      ...accounts.sellers.map((s) => sellerProfileChangedEvent(profile(s.key), s, new Date().toISOString())),
      ...plan.products.map((p) => productChangedEvent(p, new Date().toISOString())),
      ...plan.offers.flatMap((o) => {
        const product = plan.products.find((p) => p.sourceReference === o.productRef)!;
        return [offerChangedEvent(o, product.id, profile(o.sellerKey), sellerByKey.get(o.sellerKey)!), inventoryChangedEvent(o, product.id, profile(o.sellerKey))];
      }),
    ];
    for (const event of events) {
      const errors: string[] = [];
      payloadType(event.topic).isValid(event.payload, { errorHook: (path, value) => errors.push(`${path.join('.')}=${JSON.stringify(value)}`) });
      expect({ topic: event.topic, errors }).toEqual({ topic: event.topic, errors: [] });
    }
  });
});

describe('guards and args', () => {
  const url = (host: string): string => `postgresql://u:p@${host}:5432/aliceut`;

  it.each([
    ['unset NODE_ENV with a remote host', { DATABASE_URL: url('db.example.com') }],
    ['production', { NODE_ENV: 'production', DATABASE_URL: url('localhost') }],
    ['staging', { NODE_ENV: 'staging', DATABASE_URL: url('localhost') }],
    ['uat', { NODE_ENV: 'uat', DATABASE_URL: url('localhost') }],
    ['"PROD " with case and spacing', { NODE_ENV: 'PROD ', DATABASE_URL: url('localhost') }],
    ['" production"', { NODE_ENV: ' production', DATABASE_URL: url('localhost') }],
    ['a malformed URL', { DATABASE_URL: 'not a url' }],
    ['an empty URL', { DATABASE_URL: '' }],
    ['a missing URL', {}],
    ['a remote host not named by the escape hatch', { DATABASE_URL: url('db.example.com'), SEED_ALLOW_REMOTE_HOST: 'other.example.com' }],
  ])('should refuse %s', (_label, env) => {
    expect(() => assertDevEnvironment(env as Record<string, string>)).toThrow(SeedRefusedError);
  });

  it.each([
    [{ DATABASE_URL: url('localhost') }, 'localhost'],
    [{ NODE_ENV: 'development', DATABASE_URL: url('127.0.0.1') }, '127.0.0.1'],
    [{ NODE_ENV: 'test', DATABASE_URL: 'postgresql://u:p@[::1]:5432/aliceut' }, '::1'],
    [{ NODE_ENV: 'local', DATABASE_URL: url('postgres') }, 'postgres'],
    [{ DATABASE_URL: url('LOCALHOST') }, 'localhost'],
  ])('should allow %j', (env, host) => {
    expect(assertDevEnvironment(env)).toEqual({ host, local: true });
  });

  it('should allow exactly the remote host named by SEED_ALLOW_REMOTE_HOST, as a non-local target', () => {
    expect(assertDevEnvironment({ DATABASE_URL: url('dev-db.example.com'), SEED_ALLOW_REMOTE_HOST: 'dev-db.example.com' })).toEqual({ host: 'dev-db.example.com', local: false });
  });

  it('should refuse an ADMIN account on a remote host unless SEED_ALLOW_REMOTE_ADMIN=1 is also set', () => {
    const remote = { host: 'dev-db.example.com', local: false };
    expect(() => assertAdminAllowed([['BUYER'], ['ADMIN']], remote, { SEED_ALLOW_REMOTE_HOST: 'dev-db.example.com' })).toThrow(/ADMIN/);
    expect(() => assertAdminAllowed([['BUYER'], ['ADMIN']], remote, { SEED_ALLOW_REMOTE_ADMIN: '1' })).not.toThrow();
    expect(() => assertAdminAllowed([['BUYER'], ['ADMIN']], { host: 'localhost', local: true }, {})).not.toThrow();
    expect(() => assertAdminAllowed([['BUYER'], ['SELLER']], remote, {})).not.toThrow();
  });

  it('should default to events and accept --no-events', () => {
    expect(parseSeedArgs([])).toEqual({ withEvents: true });
    expect(parseSeedArgs(['--no-events'])).toEqual({ withEvents: false });
    expect(() => parseSeedArgs(['--bogus'])).toThrow(SeedRefusedError);
  });
});

describe('event partition keys', () => {
  const plan = buildPlan(loadFixture(), loadAccounts());
  const offer = plan.offers[0]!;
  const product = plan.products.find((p) => p.sourceReference === offer.productRef)!;
  const seller = loadAccounts().sellers.find((s) => s.key === offer.sellerKey)!;

  it('should key offer.changed and inventory.changed on offer_id, product.changed on product_id and seller.profile_changed on seller_id', () => {
    const profile = sellerProfileId(seller.key);
    expect(offerChangedEvent(offer, product.id, profile, seller).aggregateId).toBe(offer.id);
    expect(inventoryChangedEvent(offer, product.id, profile).aggregateId).toBe(offer.id);
    expect(productChangedEvent(product, new Date().toISOString()).aggregateId).toBe(product.id);
    expect(sellerProfileChangedEvent(profile, seller, new Date().toISOString()).aggregateId).toBe(profile);
  });
});

describe('plan stability', () => {
  it('should not change an offer or seller assignment when the fixture is reordered', () => {
    const fixture = loadFixture();
    const accounts = loadAccounts();
    const a = buildPlan(fixture, accounts);
    const b = buildPlan({ ...fixture, products: [...fixture.products].reverse() }, accounts);
    const key = (p: typeof a): string[] => p.offers.map((o) => `${o.key}:${o.variantId}:${o.onHandQty}:${o.prices.map((x) => x.amount).join('/')}`).sort();
    expect(key(b)).toEqual(key(a));
  });
});

describe('validateFixture rejections', () => {
  const fixture = loadFixture();
  const accounts = loadAccounts();
  const withProduct = (patch: Record<string, unknown>) => ({ ...fixture, products: fixture.products.map((p, i) => (i === 0 ? { ...p, ...patch } : p)) });
  const withSeller = (patch: Record<string, unknown>) => ({ ...accounts, sellers: accounts.sellers.map((s, i) => (i === 0 ? { ...s, ...patch } : s)) });

  it.each([
    ['a duplicate product source_reference', () => validateFixture(withProduct({ source_reference: fixture.products[1]!.source_reference }), accounts)],
    ['an empty source_reference', () => validateFixture(withProduct({ source_reference: ' ' }), accounts)],
    ['image_count 0', () => validateFixture(withProduct({ image_count: 0 }), accounts)],
    ['image_count 99', () => validateFixture(withProduct({ image_count: 99 }), accounts)],
    ['a zero price', () => validateFixture(withProduct({ price_usd: '0.00' }), accounts)],
    ['a non-string variant attribute', () => validateFixture(withProduct({ variants: [{ sku: 'X-1', label: 'A', attributes: { size: 5 } }] }), accounts)],
    ['a duplicate seller key', () => validateFixture(fixture, { ...accounts, sellers: accounts.sellers.map((s, i) => (i === 1 ? { ...s, key: accounts.sellers[0]!.key } : s)) })],
    ['a duplicate seller email', () => validateFixture(fixture, { ...accounts, sellers: accounts.sellers.map((s, i) => (i === 1 ? { ...s, email: accounts.sellers[0]!.email } : s)) })],
    ['an unsupported preferred_currency', () => validateFixture(fixture, { ...accounts, accounts: accounts.accounts.map((a, i) => (i === 0 ? { ...a, preferred_currency: 'EUR' as never } : a)) })],
    ['an empty tax_id', () => validateFixture(fixture, withSeller({ tax_id: '' }))],
    ['an empty postal_code', () => validateFixture(fixture, withSeller({ postal_code: ' ' }))],
    ['a lowercase country_code', () => validateFixture(fixture, withSeller({ country_code: 'us' }))],
    ['a 3-letter country_code', () => validateFixture(fixture, withSeller({ country_code: 'USA' }))],
  ])('should reject %s', (_label, run) => {
    expect(run).toThrow(SeedFixtureError);
  });
});
