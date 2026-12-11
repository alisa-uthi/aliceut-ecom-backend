/**
 * The seed's OWN integration test. The seed is dev tooling and is never a fixture for any other test.
 */
import { DataSource } from 'typeorm';

import { type AccountsFixture, type Fixture, loadAccounts, loadFixture, validateFixture } from './fixture';
import { runSeed, type SeedCounts } from './loader';
import { userIdForEmail } from './plan';
import { startTestDatabase, type TestDatabase } from '../../test-db';

jest.setTimeout(300_000);

const count = async (ds: DataSource, sql: string): Promise<number> => Number((await ds.query<Array<{ n: string }>>(sql))[0]?.n);

describe('seed:dev against real Postgres', () => {
  let db: TestDatabase;
  let ds: DataSource;
  let first: SeedCounts;
  let second: SeedCounts;
  const fixture = loadFixture();
  const accounts = loadAccounts();
  // A fast stand-in hash would hide a wrong argon2 call, so one real hash is checked below; the rest are fake.
  const fakeHash = (password: string): Promise<string> => Promise.resolve(`$fake$${password.length}`);

  const tables = [
    'identity."user"', 'seller.seller_profile', 'catalog.category', 'catalog.product', 'catalog.product_variant',
    'catalog.product_image', 'catalog.offer', 'pricing.offer_price', 'inventory.stock', 'platform.outbox_event',
  ];
  const snapshot = async (): Promise<number[]> => Promise.all(tables.map((t) => count(ds, `SELECT count(*) AS n FROM ${t}`)));

  beforeAll(async () => {
    db = await startTestDatabase();
    ds = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    validateFixture(fixture, accounts);
    first = await runSeed(ds, fixture, accounts, { withEvents: true, hashPassword: fakeHash });
  });
  let afterFirst: number[];
  beforeAll(async () => {
    afterFirst = await snapshot();
    second = await runSeed(ds, fixture, accounts, { withEvents: true, hashPassword: fakeHash });
  });
  afterAll(async () => {
    await ds.destroy();
    await db.stop();
  });

  it('should be idempotent: the second run inserts nothing and the row counts are identical', async () => {
    const afterSecond = await snapshot();
    expect(first).toMatchObject({ products: 100, categories: 30 });
    expect(Object.values(second).every((n) => n === 0)).toBe(true);
    expect(afterSecond).toEqual(afterFirst);
  });

  it('should create 100 products with a variant, an image and an offer each', async () => {
    expect(await count(ds, 'SELECT count(*) AS n FROM catalog.product')).toBe(100);
    expect(await count(ds, `SELECT count(*) AS n FROM catalog.product p WHERE NOT EXISTS (SELECT 1 FROM catalog.offer o WHERE o.product_id = p.id)`)).toBe(0);
    expect(await count(ds, `SELECT count(*) AS n FROM catalog.product p WHERE NOT EXISTS (SELECT 1 FROM catalog.product_image i WHERE i.product_id = p.id)`)).toBe(0);
    expect(await count(ds, `SELECT count(*) AS n FROM catalog.product_variant WHERE NOT (attributes ? 'variantLabel')`)).toBe(0);
    expect(await count(ds, `SELECT count(*) AS n FROM catalog.product_image WHERE storage_key ~* '^[a-z][a-z0-9+.-]*://'`)).toBe(0);
    expect(await count(ds, 'SELECT count(*) AS n FROM catalog.category WHERE parent_id IS NULL')).toBeGreaterThanOrEqual(6);
  });

  it('should seed at least 3 sellers that are APPROVED and ACTIVE, one of them seller@aliceut.dev', async () => {
    expect(await count(ds, `SELECT count(*) AS n FROM seller.seller_profile WHERE kyc_status = 'APPROVED' AND suspension_status = 'ACTIVE'`)).toBeGreaterThanOrEqual(3);
    expect(
      await count(ds, `SELECT count(*) AS n FROM seller.seller_profile s JOIN identity."user" u ON u.id = s.user_id WHERE u.email = 'seller@aliceut.dev'`),
    ).toBe(1);
  });

  it('should create the four demo accounts with the roles and account types of US-P-06', async () => {
    const rows = await ds.query<Array<{ email: string; roles: string[]; account_type: string; business_name: string | null }>>(
      `SELECT email, roles, account_type, business_name FROM identity."user" WHERE email IN ('consumer@aliceut.dev','business@aliceut.dev','seller@aliceut.dev','admin@aliceut.dev') ORDER BY email`,
    );
    expect(rows.map((r) => [r.email, r.roles, r.account_type])).toEqual([
      ['admin@aliceut.dev', ['ADMIN'], 'B2C'],
      ['business@aliceut.dev', ['BUYER'], 'B2B'],
      ['consumer@aliceut.dev', ['BUYER'], 'B2C'],
      ['seller@aliceut.dev', ['SELLER'], 'B2C'],
    ]);
    expect(rows.find((r) => r.email === 'business@aliceut.dev')?.business_name).toBeTruthy();
  });

  it('should put a SALE price on about 10 percent of offers, with no B2B_TIER, in every V1 currency', async () => {
    const offers = await count(ds, 'SELECT count(*) AS n FROM catalog.offer');
    const sales = await count(ds, `SELECT count(DISTINCT offer_id) AS n FROM pricing.offer_price WHERE price_type = 'SALE'`);
    expect(offers).toBeGreaterThanOrEqual(100);
    expect(sales).toBe(Math.round(offers / 10));
    expect(await count(ds, `SELECT count(*) AS n FROM pricing.offer_price WHERE price_type NOT IN ('LIST','SALE')`)).toBe(0);
    const currencies = await ds.query<Array<{ c: string }>>('SELECT DISTINCT native_currency_code AS c FROM catalog.offer ORDER BY 1');
    expect(currencies.map((r) => r.c)).toEqual(['JPY', 'SGD', 'THB', 'USD']);
    expect(await count(ds, `SELECT count(*) AS n FROM pricing.offer_price p JOIN catalog.offer o ON o.id = p.offer_id WHERE o.native_currency_code = 'JPY' AND p.amount <> trunc(p.amount)`)).toBe(0);
  });

  it('should give every offer a stock row and write the outbox rows that index the catalogue', async () => {
    const offers = await count(ds, 'SELECT count(*) AS n FROM catalog.offer');
    expect(await count(ds, 'SELECT count(*) AS n FROM inventory.stock')).toBe(offers);
    const byTopic = await ds.query<Array<{ topic: string; n: string }>>(`SELECT topic, count(*) AS n FROM platform.outbox_event WHERE publication_status = 'PENDING' GROUP BY topic ORDER BY topic`);
    expect(byTopic.map((r) => [r.topic, Number(r.n)])).toEqual([
      ['inventory.changed', offers],
      ['offer.changed', offers],
      ['product.changed', 100],
      ['seller.profile_changed', accounts.sellers.length],
    ]);
  });
});

describe('seed:dev with real hashing and pre-existing rows', () => {
  let db: TestDatabase;
  let ds: DataSource;
  const accounts: AccountsFixture = loadAccounts();
  const full: Fixture = loadFixture();
  // A small slice: only the hashing and pre-existence behaviour is under test, not the 100-product shape.
  const small: Fixture = { ...full, products: full.products.slice(0, 3) };

  beforeAll(async () => {
    db = await startTestDatabase();
    ds = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
  });
  afterAll(async () => {
    await ds.destroy();
    await db.stop();
  });

  it('should abort naming the email when a seed user already exists under a different id', async () => {
    await ds.query(
      `INSERT INTO identity."user" (id, email, full_name, roles, account_type, status, created_at, updated_at)
       VALUES ($1, 'Seller@Aliceut.dev', 'Stranger', ARRAY['BUYER'], 'B2C', 'ACTIVE', now(), now())`,
      ['0192b3c4-0000-7000-8000-00000000dead'],
    );
    await expect(runSeed(ds, small, accounts, { withEvents: true })).rejects.toThrow(/seller@aliceut\.dev/i);
    expect(await count(ds, 'SELECT count(*) AS n FROM seller.seller_profile')).toBe(0);
    expect(await count(ds, 'SELECT count(*) AS n FROM catalog.product')).toBe(0);
    await ds.query(`DELETE FROM identity."user"`);
  });

  it('should reuse a category that already exists under another id', async () => {
    await ds.query(
      `INSERT INTO catalog.category (id, parent_id, name, slug, is_prohibited, created_at, updated_at)
       VALUES ('0192b3c4-0000-7000-8000-00000000c0de', NULL, 'Electronics (old)', 'electronics', false, now(), now())`,
    );
    await runSeed(ds, small, accounts, { withEvents: false });
    expect(await count(ds, `SELECT count(*) AS n FROM catalog.category WHERE parent_id IS NULL AND slug = 'electronics'`)).toBe(1);
    expect(await count(ds, `SELECT count(*) AS n FROM catalog.product WHERE category_id IN (SELECT id FROM catalog.category WHERE slug IN ('audio','cameras','computers','accessories') AND parent_id = '0192b3c4-0000-7000-8000-00000000c0de')`)).toBeGreaterThan(0);
  });

  it('should hash demo passwords with argon2id at the documented parameters and leave passwordless sellers NULL and unverified', async () => {
    const rows = await ds.query<Array<{ email: string; password_hash: string | null; email_verified: boolean }>>('SELECT email, password_hash, email_verified FROM identity."user" ORDER BY email');
    expect(rows).toHaveLength(accounts.accounts.length);
    for (const account of accounts.accounts) {
      const row = rows.find((r) => r.email === account.email)!;
      if (account.password === null) {
        expect(row.password_hash).toBeNull();
        expect(row.email_verified).toBe(false);
      } else {
        expect(row.password_hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=4\$/);
        expect(row.email_verified).toBe(true);
        const { verify } = await import('argon2');
        expect(await verify(row.password_hash!, account.password)).toBe(true);
      }
    }
  });

  it('should skip an existing user with the deterministic id and log it', async () => {
    const lines: string[] = [];
    const counts = await runSeed(ds, small, accounts, { withEvents: false, log: (l) => lines.push(l), hashPassword: () => Promise.reject(new Error('must not hash an existing user')) });
    expect(counts.users).toBe(0);
    expect(lines).toContain('skipped existing user consumer@aliceut.dev');
    expect(await count(ds, `SELECT count(*) AS n FROM identity."user" WHERE id = '${userIdForEmail('consumer@aliceut.dev')}'`)).toBe(1);
  });

  it('should refuse an ADMIN account on a remote target before writing anything', async () => {
    await expect(runSeed(ds, small, accounts, { withEvents: false, target: { host: 'dev-db.example.com', local: false }, env: {} })).rejects.toThrow(/ADMIN/);
  });
});
