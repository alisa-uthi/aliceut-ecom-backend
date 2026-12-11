import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadPhase1MigrationClasses, startTestDatabase, type TestDatabase } from './test-db';

const DIR = join(__dirname, '..', 'migrations', 'phase-1');

describe('phase-1 migration files (static)', () => {
  const shells = readdirSync(DIR).filter((f) => /^0\d{3}_.+\.ts$/.test(f));

  it('should ship a .ts shell, .up.sql and .down.sql for every sequence number', () => {
    expect(shells.length).toBeGreaterThan(0);
    for (const shell of shells) {
      const stem = shell.replace(/\.ts$/, '');
      expect(readdirSync(DIR)).toEqual(expect.arrayContaining([`${stem}.up.sql`, `${stem}.down.sql`]));
    }
  });

  it('should set name to {seq}_{description}_179000000{seq} (ADR-0014)', () => {
    for (const shell of shells) {
      const [, seq, description] = /^(\d{4})_(.+)\.ts$/.exec(shell) ?? [];
      const source = readFileSync(join(DIR, shell), 'utf8');
      expect(source).toContain(`name = '${seq}_${description}_179000000${seq}';`);
    }
  });

  it('should number migrations 0001.. with no gaps and no letter suffixes', () => {
    const seqs = shells.map((s) => s.slice(0, 4)).sort();
    expect(seqs).toEqual(seqs.map((_, i) => String(i + 1).padStart(4, '0')));
  });

  it('should guard every CREATE TABLE and every DROP in the down scripts', () => {
    for (const file of readdirSync(DIR).filter((f) => f.endsWith('.sql'))) {
      const sql = readFileSync(join(DIR, file), 'utf8');
      for (const line of sql.split('\n').filter((l) => /^\s*CREATE TABLE/i.test(l))) {
        expect(line).toMatch(/IF NOT EXISTS/i);
      }
      if (file.endsWith('.down.sql')) {
        for (const line of sql.split('\n').filter((l) => /^\s*DROP /i.test(l))) {
          expect(line).toMatch(/IF EXISTS/i);
        }
      }
    }
  });
});

describe('phase-1 migrations (real Postgres)', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await startTestDatabase({ migrate: false });
  }, 180_000);

  afterAll(async () => {
    await db.stop();
  });

  it('should apply every migration to an empty database and record them in schema_migrations_phase1', async () => {
    const applied = await db.migrations.runMigrations();

    expect(applied.map((m) => m.name)).toEqual(loadPhase1MigrationClasses().map((C) => new C()).map((m) => (m as { name: string }).name));
    const rows = await db.migrations.query<Array<{ name: string }>>('SELECT name FROM schema_migrations_phase1 ORDER BY id');
    expect(rows).toHaveLength(applied.length);
  });

  // Each module migration is self-contained: its tests insert rows with placeholder ids for the tables
  // it points at. The cross-schema references (0014) would reject those, so the module tests run at the
  // state before 0014 and the cross-schema describe applies it again.
  it('should step back to before the cross-schema references (0014) for the per-module tests', async () => {
    await db.migrations.undoLastMigration(); // 0016 refresh_session active-user index
    await db.migrations.undoLastMigration(); // 0015 retention indexes
    await db.migrations.undoLastMigration(); // 0014 cross-schema references

    const rows = await db.migrations.query<Array<{ name: string }>>('SELECT name FROM schema_migrations_phase1 ORDER BY id DESC LIMIT 1');
    expect(rows[0]?.name).toBe('0013_create_admin_tables_1790000000013');
  });

  it('should create exactly the ten module schemas and nothing in public', async () => {
    const schemas = await db.migrations.query<Array<{ schema_name: string }>>(
      `SELECT schema_name FROM information_schema.schemata
        WHERE schema_name IN ('identity','catalog','pricing','inventory','cart','orders','seller','admin','notifications','platform')`,
    );
    const publicTables = await db.migrations.query<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> 'schema_migrations_phase1'`,
    );

    expect(schemas).toHaveLength(10);
    expect(publicTables).toEqual([]);
  });

  it('should create no enum type: allowed values live in code and the columns are plain TEXT', async () => {
    const enums = await db.migrations.query<Array<{ type_name: string }>>(
      `SELECT n.nspname || '.' || t.typname AS type_name FROM pg_type t
         JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typtype = 'e'`,
    );
    const statusCols = await db.migrations.query<Array<{ data_type: string }>>(
      `SELECT data_type FROM information_schema.columns
        WHERE (table_schema, table_name, column_name) IN
          (('platform','outbox_event','publication_status'),('catalog','product','status'),('catalog','offer','status'))`,
    );

    expect(enums).toEqual([]);
    expect(statusCols).toHaveLength(3);
    expect(statusCols.every((col) => col.data_type === 'text')).toBe(true);
  });

  it('should define platform.outbox_event with the ERD columns, nullability and defaults', async () => {
    const cols = await db.migrations.query<Array<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>>(
      `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'platform' AND table_name = 'outbox_event'`,
    );
    const byName = Object.fromEntries(cols.map((c) => [c.column_name, c]));

    const notNull = ['id', 'aggregate_type', 'aggregate_id', 'topic', 'key', 'event_type', 'event_version', 'payload', 'correlation_id', 'occurred_at', 'publication_status', 'attempt_count', 'created_at', 'updated_at'];
    expect(Object.keys(byName).sort()).toEqual([...notNull, 'published_at'].sort());
    for (const name of notNull) {
      expect(byName[name]?.is_nullable).toBe('NO');
    }
    expect(byName['published_at']?.is_nullable).toBe('YES');
    expect(byName['id']?.column_default).toBe('uuidv7()');
    expect(byName['publication_status']?.column_default).toContain("'PENDING'");
    expect(byName['attempt_count']?.column_default).toBe('0');
    expect(byName['payload']?.data_type).toBe('jsonb');
    expect(byName['aggregate_id']?.data_type).toBe('uuid');
  });

  it('should reject an outbox insert that names only a topic and a payload', async () => {
    await expect(
      db.migrations.query(`INSERT INTO platform.outbox_event (topic, payload) VALUES ('t', '{}'::jsonb)`),
    ).rejects.toThrow(/null value in column/);
  });

  it('should define platform.processed_event with PK (consumer_group, event_id) and the retention index', async () => {
    const pk = await db.migrations.query<Array<{ attname: string }>>(
      `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = 'platform.processed_event'::regclass AND i.indisprimary ORDER BY array_position(i.indkey::int[], a.attnum)`,
    );
    const idx = await db.migrations.query<Array<{ indexname: string }>>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'platform' ORDER BY indexname`,
    );

    expect(pk.map((r) => r.attname)).toEqual(['consumer_group', 'event_id']);
    expect(idx.map((r) => r.indexname)).toEqual(
      expect.arrayContaining([
        'ix_processed_event_processed_at',
        'ix_outbox_event_pending',
        'ix_outbox_event_failed',
        'ix_outbox_event_published_at',
        'ix_outbox_event_open_key',
      ]),
    );
  });

  it('should make the relay, failed and retention indexes partial, on the columns their queries use (0004)', async () => {
    const defs = await db.migrations.query<Array<{ indexname: string; indexdef: string }>>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'platform' AND tablename = 'outbox_event'",
    );
    const byName = Object.fromEntries(defs.map((d) => [d.indexname, d.indexdef]));

    expect(byName['ix_outbox_event_pending']).toMatch(/\(created_at, id\) WHERE .*PENDING/);
    expect(byName['ix_outbox_event_failed']).toMatch(/\(updated_at\) WHERE .*FAILED/);
    expect(byName['ix_outbox_event_published_at']).toMatch(/\(published_at\) WHERE .*PUBLISHED/);
    expect(byName['ix_outbox_event_open_key']).toMatch(/\(key, created_at, id\) WHERE .*PUBLISHED/);
  });

  it('should vacuum the outbox table on a fixed dead-row count, lightly throttled, with 2% fresh statistics (0004)', async () => {
    const rows = await db.migrations.query<Array<{ reloptions: string[] | null }>>(
      "SELECT reloptions FROM pg_class WHERE oid = 'platform.outbox_event'::regclass",
    );

    expect([...(rows[0]?.reloptions ?? [])].sort()).toEqual([
      'autovacuum_analyze_scale_factor=0.02',
      'autovacuum_vacuum_cost_delay=2',
      'autovacuum_vacuum_scale_factor=0',
      'autovacuum_vacuum_threshold=5000',
    ]);
  });

  describe('catalog schema (0005)', () => {
    const NOW = "'2026-01-01T00:00:00Z'";

    const insertCategory = async (slug: string, parent: string | null = null, prohibited = false): Promise<string> => {
      const rows = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.category (parent_id, name, slug, is_prohibited, created_at, updated_at)
         VALUES (${parent ? `'${parent}'` : 'NULL'}, '${slug}', '${slug}', ${prohibited}, ${NOW}, ${NOW}) RETURNING id`,
      );
      return rows[0]!.id;
    };
    const insertProduct = async (categoryId: string): Promise<string> => {
      const rows = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product (category_id, title, status, created_at, updated_at)
         VALUES ('${categoryId}', 'p', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      return rows[0]!.id;
    };
    const insertVariant = async (productId: string, sku: string): Promise<string> => {
      const rows = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at)
         VALUES ('${productId}', '${sku}', '{}'::jsonb, ${NOW}, ${NOW}) RETURNING id`,
      );
      return rows[0]!.id;
    };
    const insertOffer = (productId: string, variantId: string | null): Promise<unknown> =>
      db.migrations.query(
        `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at)
         VALUES (uuidv7(), '${productId}', ${variantId ? `'${variantId}'` : 'NULL'}, 'USD', 'ACTIVE', ${NOW}, ${NOW})`,
      );

    it('should carry no price column on product and native_currency_code on offer', async () => {
      const cols = await db.migrations.query<Array<{ table_name: string; column_name: string }>>(
        `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'catalog'`,
      );
      const names = (t: string): string[] => cols.filter((c) => c.table_name === t).map((c) => c.column_name);

      expect(names('product').some((c) => /price|amount|currency/.test(c))).toBe(false);
      expect(names('offer')).toContain('native_currency_code');
      expect(names('category')).toContain('is_prohibited');
    });

    it('should default category.is_prohibited to false', async () => {
      const id = await insertCategory('default-flag');
      const rows = await db.migrations.query<Array<{ is_prohibited: boolean }>>(
        `SELECT is_prohibited FROM catalog.category WHERE id = '${id}'`,
      );
      expect(rows[0]?.is_prohibited).toBe(false);
    });

    it('should keep slugs unique among siblings, including root categories', async () => {
      const root = await insertCategory('root-a');
      await insertCategory('child', root);

      await expect(insertCategory('child', root)).rejects.toThrow(/ux_category_parent_slug/);
      await expect(insertCategory('root-a')).rejects.toThrow(/ux_category_parent_slug/);
      await expect(insertCategory('child', await insertCategory('root-b'))).resolves.toBeDefined();
    });

    it('should make offer.variant_id NOT NULL', async () => {
      const product = await insertProduct(await insertCategory('cat-notnull'));
      await expect(insertOffer(product, null)).rejects.toThrow(/null value in column "variant_id"/);
    });

    it('should reject an offer whose variant belongs to another product (ADR-0013)', async () => {
      const category = await insertCategory('cat-composite');
      const productA = await insertProduct(category);
      const productB = await insertProduct(category);
      const variantOfB = await insertVariant(productB, 'DEFAULT');

      await expect(insertOffer(productA, variantOfB)).rejects.toThrow(/fk_offer_variant_product/);
      await expect(insertOffer(productB, variantOfB)).resolves.toBeDefined();
    });

    it('should allow one DEFAULT variant per product and resolve a concurrent insert with ON CONFLICT (ADR-0013)', async () => {
      const category = await insertCategory('cat-sku');
      const product = await insertProduct(category);
      await insertVariant(product, 'DEFAULT');

      await expect(insertVariant(product, 'DEFAULT')).rejects.toThrow(/ux_product_variant_product_sku/);
      await expect(insertVariant(await insertProduct(category), 'DEFAULT')).resolves.toBeDefined();
      await expect(
        db.migrations.query(
          `INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at)
           VALUES ('${product}', 'DEFAULT', '{}'::jsonb, ${NOW}, ${NOW}) ON CONFLICT (product_id, sku) DO NOTHING`,
        ),
      ).resolves.not.toThrow();
    });

    it('should keep image position unique per product and refuse a URL as storage_key (ADR-0003)', async () => {
      const product = await insertProduct(await insertCategory('cat-image'));
      const insertImage = (key: string, position: number): Promise<unknown> =>
        db.migrations.query(
          `INSERT INTO catalog.product_image (product_id, storage_key, position, created_at, updated_at)
           VALUES ('${product}', '${key}', ${position}, ${NOW}, ${NOW})`,
        );

      await expect(insertImage('products/abc/img.jpg', 1)).resolves.toBeDefined();
      await expect(insertImage('products/abc/other.jpg', 1)).rejects.toThrow(/ux_product_image_product_position/);
      await expect(insertImage('https://cdn.example.com/img.jpg', 2)).rejects.toThrow(/ck_product_image_storage_key_not_url/);
    });

    it('should reject an offer status_changed_reason outside the ERD list', async () => {
      const product = await insertProduct(await insertCategory('cat-reason'));
      const variant = await insertVariant(product, 'DEFAULT');

      await expect(
        db.migrations.query(
          `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, status_changed_reason, created_at, updated_at)
           VALUES (uuidv7(), '${product}', '${variant}', 'USD', 'INACTIVE', 'BOGUS', ${NOW}, ${NOW})`,
        ),
      ).rejects.toThrow(/ck_offer_status_changed_reason/);
    });
  });

  describe('pricing schema (0006)', () => {
    const NOW = "'2026-01-01T00:00:00Z'";

    const insertOffer = async (): Promise<string> => {
      const category = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.category (name, slug, created_at, updated_at) VALUES ('c', 'pricing-' || uuidv7(), ${NOW}, ${NOW}) RETURNING id`,
      );
      const product = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product (category_id, title, status, created_at, updated_at)
         VALUES ('${category[0]!.id}', 'p', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      const variant = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at)
         VALUES ('${product[0]!.id}', 'DEFAULT', '{}'::jsonb, ${NOW}, ${NOW}) RETURNING id`,
      );
      const offer = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at)
         VALUES (uuidv7(), '${product[0]!.id}', '${variant[0]!.id}', 'USD', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      return offer[0]!.id;
    };

    const insertPrice = (
      offerId: string,
      opts: { amount?: string; type?: string; minQty?: number; starts?: string | null; ends?: string | null; inactive?: boolean } = {},
    ): Promise<unknown> => {
      const { amount = '10.0000', type = 'LIST', minQty = 1, starts = null, ends = null, inactive = false } = opts;
      const ts = (v: string | null): string => (v === null ? 'NULL' : `'${v}'`);
      return db.migrations.query(
        `INSERT INTO pricing.offer_price (offer_id, amount, price_type, min_qty, starts_at, ends_at, inactive_at, created_at, updated_at)
         VALUES ('${offerId}', ${amount}, '${type}', ${minQty}, ${ts(starts)}, ${ts(ends)}, ${inactive ? NOW : 'NULL'}, ${NOW}, ${NOW})`,
      );
    };

    it('should seed exactly the four V1 currencies with their minor_unit_scale', async () => {
      const rows = await db.migrations.query<Array<{ code: string; minor_unit_scale: number; is_seller_price_allowed: boolean }>>(
        'SELECT code, minor_unit_scale, is_seller_price_allowed FROM pricing.currency ORDER BY code',
      );

      expect(rows).toEqual([
        { code: 'JPY', minor_unit_scale: 0, is_seller_price_allowed: true },
        { code: 'SGD', minor_unit_scale: 2, is_seller_price_allowed: true },
        { code: 'THB', minor_unit_scale: 2, is_seller_price_allowed: true },
        { code: 'USD', minor_unit_scale: 2, is_seller_price_allowed: true },
      ]);
    });

    it('should type amounts NUMERIC(19,4) and FX rates NUMERIC(19,8)', async () => {
      const rows = await db.migrations.query<Array<{ table_name: string; column_name: string; numeric_precision: number; numeric_scale: number }>>(
        `SELECT table_name, column_name, numeric_precision, numeric_scale FROM information_schema.columns
          WHERE table_schema = 'pricing' AND data_type = 'numeric'`,
      );
      const byKey = Object.fromEntries(rows.map((r) => [`${r.table_name}.${r.column_name}`, `${r.numeric_precision},${r.numeric_scale}`]));

      expect(byKey).toEqual({ 'offer_price.amount': '19,4', 'fx_rate.rate': '19,8' });
    });

    it('should carry no currency column on offer_price', async () => {
      const cols = await db.migrations.query<Array<{ column_name: string }>>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'pricing' AND table_name = 'offer_price'`,
      );

      expect(cols.map((c) => c.column_name).some((c) => /currency/.test(c))).toBe(false);
    });

    it('should reject a negative amount and a min_qty other than 1', async () => {
      const offer = await insertOffer();

      await expect(insertPrice(offer, { amount: '-0.0001' })).rejects.toThrow(/ck_offer_price_amount/);
      await expect(insertPrice(offer, { minQty: 2 })).rejects.toThrow(/ck_offer_price_min_qty/);
      await expect(insertPrice(offer, { amount: '0' })).resolves.toBeDefined();
    });

    it('should allow one live LIST price per offer, and a new one once the old is inactive', async () => {
      const offer = await insertOffer();
      await insertPrice(offer);

      await expect(insertPrice(offer, { amount: '12' })).rejects.toThrow(/ux_offer_price_live_list/);
      await expect(insertPrice(await insertOffer())).resolves.toBeDefined();
      await expect(insertPrice(offer, { amount: '11', inactive: true })).resolves.toBeDefined();
      await expect(insertPrice(offer, { amount: '11', inactive: true })).resolves.toBeDefined();
    });

    it('should require a bounded window on a SALE and none on a LIST', async () => {
      const offer = await insertOffer();

      await expect(insertPrice(offer, { type: 'SALE' })).rejects.toThrow(/ck_offer_price_validity_window/);
      await expect(insertPrice(offer, { type: 'SALE', starts: '2026-02-01T00:00:00Z', ends: '2026-02-01T00:00:00Z' })).rejects.toThrow(
        /ck_offer_price_validity_window/,
      );
      await expect(insertPrice(offer, { type: 'LIST', starts: '2026-02-01T00:00:00Z', ends: '2026-03-01T00:00:00Z' })).rejects.toThrow(
        /ck_offer_price_validity_window/,
      );
    });

    it('should reject overlapping live SALE periods, but allow adjacent, inactive and other-offer ones (US-S-04b)', async () => {
      const offer = await insertOffer();
      await insertPrice(offer, { type: 'SALE', starts: '2026-02-01T00:00:00Z', ends: '2026-03-01T00:00:00Z' });

      await expect(insertPrice(offer, { type: 'SALE', starts: '2026-02-15T00:00:00Z', ends: '2026-04-01T00:00:00Z' })).rejects.toThrow(
        /ex_offer_price_sale_overlap/,
      );
      await expect(insertPrice(offer, { type: 'SALE', starts: '2026-03-01T00:00:00Z', ends: '2026-04-01T00:00:00Z' })).resolves.toBeDefined();
      await expect(
        insertPrice(offer, { type: 'SALE', starts: '2026-02-10T00:00:00Z', ends: '2026-02-20T00:00:00Z', inactive: true }),
      ).resolves.toBeDefined();
      await expect(
        insertPrice(await insertOffer(), { type: 'SALE', starts: '2026-02-01T00:00:00Z', ends: '2026-03-01T00:00:00Z' }),
      ).resolves.toBeDefined();
    });

    it('should let a LIST and a SALE coexist on one offer', async () => {
      const offer = await insertOffer();

      await insertPrice(offer);
      await expect(insertPrice(offer, { type: 'SALE', amount: '8', starts: '2026-02-01T00:00:00Z', ends: '2026-03-01T00:00:00Z' })).resolves.toBeDefined();
    });

    it('should reference catalog.offer from offer_price', async () => {
      await expect(insertPrice('019b0000-0000-7000-8000-000000000000')).rejects.toThrow(/offer_price_offer_id_fkey/);
    });

    it('should key fx_rate by the ordered pair, hold a positive rate and reference pricing.currency', async () => {
      const insertRate = (base: string, quote: string, rate: string): Promise<unknown> =>
        db.migrations.query(
          `INSERT INTO pricing.fx_rate (base_currency_code, quote_currency_code, rate, as_of, provider, created_at, updated_at)
           VALUES ('${base}', '${quote}', ${rate}, ${NOW}, 'test', ${NOW}, ${NOW})`,
        );

      await expect(insertRate('USD', 'THB', '35.12345678')).resolves.toBeDefined();
      await expect(insertRate('THB', 'USD', '0.02847000')).resolves.toBeDefined();
      await expect(insertRate('USD', 'THB', '36')).rejects.toThrow(/fx_rate_pkey/);
      await expect(insertRate('USD', 'JPY', '0')).rejects.toThrow(/ck_fx_rate_positive/);
      await expect(insertRate('USD', 'EUR', '0.9')).rejects.toThrow(/fx_rate_quote_currency_code_fkey/);
      const stored = await db.migrations.query<Array<{ rate: string }>>(
        `SELECT rate FROM pricing.fx_rate WHERE base_currency_code = 'USD' AND quote_currency_code = 'THB'`,
      );
      expect(stored[0]?.rate).toBe('35.12345678');
    });
  });

  describe('seller schema (0007)', () => {
    const NOW = "'2026-01-01T00:00:00Z'";

    const insertProfile = async (overrides: Record<string, string | null> = {}): Promise<string> => {
      const cols: Record<string, string | null> = {
        user_id: 'uuidv7()',
        business_name: "'Acme'",
        tax_id: "'TX-1'",
        address_line_1: "'1 Main St'",
        city: "'Bangkok'",
        postal_code: "'10110'",
        country_code: "'TH'",
        kyc_status: "'PENDING_KYC'",
        created_at: NOW,
        updated_at: NOW,
        ...overrides,
      };
      const rows = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO seller.seller_profile (${Object.keys(cols).join(', ')})
         VALUES (${Object.values(cols).map((v) => v ?? 'NULL').join(', ')}) RETURNING id`,
      );
      return rows[0]!.id;
    };

    const insertApplication = async (
      profileId: string,
      opts: { status?: string; supersedes?: string | null; submittedAt?: string; country?: string } = {},
    ): Promise<string> => {
      const { status = 'PENDING', supersedes = null, submittedAt = '2026-01-01T00:00:00Z', country = 'TH' } = opts;
      const rows = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO seller.kyc_application
           (seller_profile_id, supersedes_application_id, submitted_data, document_references, status, submitted_at, review_due_at, created_at, updated_at)
         VALUES ('${profileId}', ${supersedes ? `'${supersedes}'` : 'NULL'}, '{"country":"${country}"}'::jsonb, '[]'::jsonb, '${status}',
                 '${submittedAt}', '${submittedAt}'::timestamptz + interval '3 days', ${NOW}, ${NOW}) RETURNING id`,
      );
      return rows[0]!.id;
    };

    it('should make business_name, tax_id and the six address columns NOT NULL where ADR-0007 requires', async () => {
      const cols = await db.migrations.query<Array<{ column_name: string; is_nullable: string }>>(
        `SELECT column_name, is_nullable FROM information_schema.columns WHERE table_schema = 'seller' AND table_name = 'seller_profile'`,
      );
      const nullable = Object.fromEntries(cols.map((c) => [c.column_name, c.is_nullable === 'YES']));

      for (const name of ['business_name', 'tax_id', 'address_line_1', 'city', 'postal_code', 'country_code', 'kyc_status', 'suspension_status', 'user_id']) {
        expect(nullable[name]).toBe(false);
      }
      for (const name of ['address_line_2', 'state_region', 'suspended_until', 'suspension_reason']) {
        expect(nullable[name]).toBe(true);
      }
      await expect(insertProfile({ tax_id: null })).rejects.toThrow(/null value in column "tax_id"/);
      await expect(insertProfile({ address_line_1: null })).rejects.toThrow(/null value in column "address_line_1"/);
    });

    it('should default suspension_status to ACTIVE and keep one profile per user', async () => {
      const userId = '019b0000-0000-7000-8000-0000000000aa';
      const id = await insertProfile({ user_id: `'${userId}'` });
      const rows = await db.migrations.query<Array<{ suspension_status: string }>>(
        `SELECT suspension_status FROM seller.seller_profile WHERE id = '${id}'`,
      );

      expect(rows[0]?.suspension_status).toBe('ACTIVE');
      await expect(insertProfile({ user_id: `'${userId}'` })).rejects.toThrow(/ux_seller_profile_user_id/);
    });

    it('should accept only upper-case two-letter country codes', async () => {
      await expect(insertProfile({ country_code: "'th'" })).rejects.toThrow(/ck_seller_profile_country_code/);
      await expect(insertProfile({ country_code: "'THA'" })).rejects.toThrow(/value too long|ck_seller_profile_country_code/);
      await expect(insertProfile({ country_code: "'SG'" })).resolves.toBeDefined();
    });

    it('should persist review_due_at on the application and refuse an insert without it', async () => {
      const profile = await insertProfile();
      const application = await insertApplication(profile, { submittedAt: '2026-03-02T09:00:00Z' });
      const rows = await db.migrations.query<Array<{ due: Date }>>(
        `SELECT review_due_at AS due FROM seller.kyc_application WHERE id = '${application}'`,
      );

      expect(rows[0]?.due.toISOString()).toBe('2026-03-05T09:00:00.000Z');
      await expect(
        db.migrations.query(
          `INSERT INTO seller.kyc_application (seller_profile_id, submitted_data, document_references, status, submitted_at, created_at, updated_at)
           VALUES ('${profile}', '{}'::jsonb, '[]'::jsonb, 'PENDING', ${NOW}, ${NOW}, ${NOW})`,
        ),
      ).rejects.toThrow(/null value in column "review_due_at"/);
    });

    it('should chain a resubmission to the rejected application it supersedes (ADR-0021)', async () => {
      const profile = await insertProfile();
      const first = await insertApplication(profile, { status: 'REJECTED' });
      const second = await insertApplication(profile, { supersedes: first, submittedAt: '2026-02-01T00:00:00Z' });

      const rows = await db.migrations.query<Array<{ supersedes_application_id: string | null }>>(
        `SELECT supersedes_application_id FROM seller.kyc_application WHERE id = '${second}'`,
      );
      expect(rows[0]?.supersedes_application_id).toBe(first);
      await expect(insertApplication(profile, { status: 'REJECTED', supersedes: first })).rejects.toThrow(/ux_kyc_application_supersedes/);
      await expect(
        insertApplication(profile, { status: 'REJECTED', supersedes: '019b0000-0000-7000-8000-000000000000' }),
      ).rejects.toThrow(/supersedes_application_id_fkey/);
    });

    it('should allow only one PENDING or UNDER_REVIEW application per seller', async () => {
      const profile = await insertProfile();
      await insertApplication(profile, { status: 'REJECTED' });
      await insertApplication(profile, { status: 'APPROVED' });
      await insertApplication(profile, { status: 'PENDING' });

      await expect(insertApplication(profile, { status: 'PENDING' })).rejects.toThrow(/ux_kyc_application_one_open_per_seller/);
      await expect(insertApplication(profile, { status: 'UNDER_REVIEW' })).rejects.toThrow(/ux_kyc_application_one_open_per_seller/);
      await expect(insertApplication(await insertProfile(), { status: 'PENDING' })).resolves.toBeDefined();
    });

    it('should reference seller_profile from kyc_application', async () => {
      await expect(insertApplication('019b0000-0000-7000-8000-000000000000')).rejects.toThrow(/kyc_application_seller_profile_id_fkey/);
    });

    it('should ship the admin-queue, country, SLA and suspension-expiry indexes', async () => {
      const idx = await db.migrations.query<Array<{ indexname: string }>>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'seller'`,
      );

      expect(idx.map((r) => r.indexname)).toEqual(
        expect.arrayContaining([
          'ix_seller_profile_suspension_expiry',
          'ix_kyc_application_queue',
          'ix_kyc_application_country',
          'ix_kyc_application_pending_due',
          'ix_kyc_application_seller_latest',
        ]),
      );
    });
  });

  describe('inventory schema (0008)', () => {
    const NOW = "'2026-01-01T00:00:00Z'";

    const insertOffer = async (): Promise<{ offerId: string; productId: string }> => {
      const category = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.category (name, slug, created_at, updated_at) VALUES ('c', 'inv-' || uuidv7(), ${NOW}, ${NOW}) RETURNING id`,
      );
      const product = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product (category_id, title, status, created_at, updated_at)
         VALUES ('${category[0]!.id}', 'p', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      const variant = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at)
         VALUES ('${product[0]!.id}', 'DEFAULT', '{}'::jsonb, ${NOW}, ${NOW}) RETURNING id`,
      );
      const offer = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at)
         VALUES (uuidv7(), '${product[0]!.id}', '${variant[0]!.id}', 'USD', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      return { offerId: offer[0]!.id, productId: product[0]!.id };
    };

    const insertStock = (offerId: string, productId: string | null, onHand: number, reserved = 0, extra = ''): Promise<unknown> =>
      db.migrations.query(
        `INSERT INTO inventory.stock (offer_id, product_id, on_hand_qty, reserved_qty${extra ? ', low_stock_threshold' : ''}, created_at, updated_at)
         VALUES ('${offerId}', ${productId ? `'${productId}'` : 'NULL'}, ${onHand}, ${reserved}${extra ? `, ${extra}` : ''}, ${NOW}, ${NOW})`,
      );

    const insertReservation = (offerId: string, opts: { quantity?: number; fulfillmentId?: string | null } = {}): Promise<unknown> => {
      const { quantity = 1, fulfillmentId = null } = opts;
      return db.migrations.query(
        `INSERT INTO inventory.stock_reservation (offer_id, order_id, fulfillment_id, quantity, status, expires_at, created_at, updated_at)
         VALUES ('${offerId}', uuidv7(), ${fulfillmentId ? `'${fulfillmentId}'` : 'NULL'}, ${quantity}, 'ACTIVE', '2026-01-01T00:15:00Z', ${NOW}, ${NOW})`,
      );
    };

    it('should key stock by offer, require product_id (ADR-0026), and default threshold 5 and version 0', async () => {
      const { offerId, productId } = await insertOffer();

      await expect(insertStock(offerId, null, 10)).rejects.toThrow(/null value in column "product_id"/);
      await insertStock(offerId, productId, 10);
      const rows = await db.migrations.query<Array<{ low_stock_threshold: number; version: string; reserved_qty: number }>>(
        `SELECT low_stock_threshold, version, reserved_qty FROM inventory.stock WHERE offer_id = '${offerId}'`,
      );
      expect(rows[0]).toEqual({ low_stock_threshold: 5, version: '0', reserved_qty: 0 });
      await expect(insertStock(offerId, productId, 10)).rejects.toThrow(/stock_pkey/);
      await expect(insertStock('019b0000-0000-7000-8000-000000000000', productId, 1)).rejects.toThrow(/stock_offer_id_fkey/);
    });

    it('should refuse negative stock, reserved above on-hand, and a non-positive threshold', async () => {
      const a = await insertOffer();
      const b = await insertOffer();
      const c = await insertOffer();

      await expect(insertStock(a.offerId, a.productId, -1)).rejects.toThrow(/ck_stock_on_hand_qty/);
      await expect(insertStock(a.offerId, a.productId, 5, 6)).rejects.toThrow(/ck_stock_reserved_qty/);
      await expect(insertStock(b.offerId, b.productId, 5, -1)).rejects.toThrow(/ck_stock_reserved_qty/);
      await expect(insertStock(c.offerId, c.productId, 5, 0, '0')).rejects.toThrow(/ck_stock_low_stock_threshold/);
      await expect(insertStock(a.offerId, a.productId, 5, 5)).resolves.toBeDefined();
    });

    it('should reject lowering on_hand below the reserved quantity as a constraint violation', async () => {
      const { offerId, productId } = await insertOffer();
      await insertStock(offerId, productId, 10, 4);

      await expect(db.migrations.query(`UPDATE inventory.stock SET on_hand_qty = 3 WHERE offer_id = '${offerId}'`)).rejects.toThrow(
        /ck_stock_reserved_qty/,
      );
      await expect(db.migrations.query(`UPDATE inventory.stock SET on_hand_qty = 4 WHERE offer_id = '${offerId}'`)).resolves.toBeDefined();
    });

    it('should store no available-quantity column (it is derived at read time)', async () => {
      const cols = await db.migrations.query<Array<{ column_name: string }>>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'inventory' AND table_name = 'stock'`,
      );

      expect(cols.map((c) => c.column_name).sort()).toEqual(
        ['created_at', 'low_stock_threshold', 'offer_id', 'on_hand_qty', 'product_id', 'reserved_qty', 'updated_at', 'version'].sort(),
      );
    });

    it('should hold reservations with a positive quantity, a nullable fulfillment_id and a required expires_at', async () => {
      const { offerId, productId } = await insertOffer();
      await insertStock(offerId, productId, 10);

      await expect(insertReservation(offerId, { quantity: 0 })).rejects.toThrow(/ck_stock_reservation_quantity/);
      await expect(insertReservation(offerId)).resolves.toBeDefined();
      await expect(insertReservation(offerId, { fulfillmentId: '019b0000-0000-7000-8000-0000000000bb' })).resolves.toBeDefined();
      await expect(
        db.migrations.query(
          `INSERT INTO inventory.stock_reservation (offer_id, order_id, quantity, status, created_at, updated_at)
           VALUES ('${offerId}', uuidv7(), 1, 'ACTIVE', ${NOW}, ${NOW})`,
        ),
      ).rejects.toThrow(/null value in column "expires_at"/);
    });

    it('should reference inventory.stock from a reservation', async () => {
      await expect(insertReservation('019b0000-0000-7000-8000-000000000000')).rejects.toThrow(/stock_reservation_offer_id_fkey/);
    });

    it('should ship the fulfillment and expiry-sweep indexes, the sweep one partial on unplaced ACTIVE rows', async () => {
      const defs = await db.migrations.query<Array<{ indexname: string; indexdef: string }>>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'inventory' AND tablename = 'stock_reservation'`,
      );
      const byName = Object.fromEntries(defs.map((d) => [d.indexname, d.indexdef]));

      expect(byName['ix_stock_reservation_fulfillment_id']).toMatch(/\(fulfillment_id\)/);
      expect(byName['ix_stock_reservation_expiry']).toMatch(/\(expires_at\) WHERE .*ACTIVE.*fulfillment_id IS NULL/);
    });
  });

  describe('identity schema (0009)', () => {
    const NOW = "'2026-01-01T00:00:00Z'";

    const insertUser = async (email: string, overrides: Record<string, string> = {}): Promise<string> => {
      const cols: Record<string, string> = {
        email: `'${email}'`,
        full_name: "'Test User'",
        account_type: "'B2C'",
        status: "'ACTIVE'",
        created_at: NOW,
        updated_at: NOW,
        ...overrides,
      };
      const rows = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO identity."user" (${Object.keys(cols).join(', ')}) VALUES (${Object.values(cols).join(', ')}) RETURNING id`,
      );
      return rows[0]!.id;
    };

    it('should default roles to BUYER, email_verified to false, and allow a null password_hash for OAuth-only accounts', async () => {
      const id = await insertUser('defaults@example.com');
      const rows = await db.migrations.query<Array<{ roles: string[]; email_verified: boolean; password_hash: string | null }>>(
        `SELECT roles, email_verified, password_hash FROM identity."user" WHERE id = '${id}'`,
      );

      expect(rows[0]).toEqual({ roles: ['BUYER'], email_verified: false, password_hash: null });
      await expect(insertUser('empty-roles@example.com', { roles: "'{}'::text[]" })).rejects.toThrow(/ck_user_roles_not_empty/);
      await expect(insertUser('multi@example.com', { roles: "ARRAY['BUYER','SELLER']" })).resolves.toBeDefined();
    });

    it('should keep email unique case-insensitively', async () => {
      await insertUser('Mixed.Case@Example.com');

      await expect(insertUser('mixed.case@example.com')).rejects.toThrow(/ux_user_email_lower/);
    });

    it('should hold the logo as an object key, never a URL (ADR-0023), and cap business_name at 120', async () => {
      await expect(insertUser('logo-url@example.com', { business_logo_storage_key: "'https://cdn.example.com/l.png'" })).rejects.toThrow(
        /ck_user_logo_storage_key_not_url/,
      );
      await expect(insertUser('logo-key@example.com', { business_logo_storage_key: "'logos/abc/def.png'" })).resolves.toBeDefined();
      await expect(insertUser('long-name@example.com', { business_name: `'${'x'.repeat(121)}'` })).rejects.toThrow(/value too long/);
    });

    it('should make (provider, provider_subject) unique on oauth_identity', async () => {
      const user = await insertUser('oauth@example.com');
      const insertOauth = (subject: string): Promise<unknown> =>
        db.migrations.query(
          `INSERT INTO identity.oauth_identity (user_id, provider, provider_subject, created_at, updated_at)
           VALUES ('${user}', 'GOOGLE', '${subject}', ${NOW}, ${NOW})`,
        );

      await insertOauth('sub-1');
      await expect(insertOauth('sub-1')).rejects.toThrow(/ux_oauth_identity_provider_subject/);
      await expect(insertOauth('sub-2')).resolves.toBeDefined();
    });

    it('should set replaced_by_id to NULL when the session it points at is deleted (ADR-0024)', async () => {
      const user = await insertUser('session@example.com');
      const insertSession = async (hash: string, replacedBy: string | null = null): Promise<string> => {
        const rows = await db.migrations.query<Array<{ id: string }>>(
          `INSERT INTO identity.refresh_session (user_id, token_hash, expires_at, replaced_by_id, created_at, updated_at)
           VALUES ('${user}', '${hash}', '2026-02-01T00:00:00Z', ${replacedBy ? `'${replacedBy}'` : 'NULL'}, ${NOW}, ${NOW}) RETURNING id`,
        );
        return rows[0]!.id;
      };
      const successor = await insertSession('hash-successor');
      const ancestor = await insertSession('hash-ancestor', successor);

      await db.migrations.query(`DELETE FROM identity.refresh_session WHERE id = '${successor}'`);
      const rows = await db.migrations.query<Array<{ replaced_by_id: string | null }>>(
        `SELECT replaced_by_id FROM identity.refresh_session WHERE id = '${ancestor}'`,
      );

      expect(rows[0]?.replaced_by_id).toBeNull();
      await expect(insertSession('hash-ancestor')).rejects.toThrow(/ux_refresh_session_token_hash/);
    });

    it('should ship the refresh_session cleanup indexes named in the ERD, each partial', async () => {
      const defs = await db.migrations.query<Array<{ indexname: string; indexdef: string }>>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'identity' AND tablename = 'refresh_session'`,
      );
      const byName = Object.fromEntries(defs.map((d) => [d.indexname, d.indexdef]));

      expect(byName['ix_refresh_replaced_by']).toMatch(/\(replaced_by_id\) WHERE \(?replaced_by_id IS NOT NULL/);
      expect(byName['ix_refresh_revoked_at']).toMatch(/\(revoked_at\) WHERE \(?revoked_at IS NOT NULL/);
      expect(byName['ix_refresh_lapsed_expires_at']).toMatch(/\(expires_at\) WHERE \(?revoked_at IS NULL/);
    });

    it('should require address fields, upper-case country codes, and at most one default address per user', async () => {
      const user = await insertUser('address@example.com');
      const insertAddress = (opts: { country?: string; isDefault?: boolean; line1?: string | null } = {}): Promise<unknown> => {
        const { country = 'TH', isDefault = false, line1 = '1 Main St' } = opts;
        return db.migrations.query(
          `INSERT INTO identity.address (user_id, recipient_name, address_line_1, city, postal_code, country_code, is_default, created_at, updated_at)
           VALUES ('${user}', 'R', ${line1 === null ? 'NULL' : `'${line1}'`}, 'Bangkok', '10110', '${country}', ${isDefault}, ${NOW}, ${NOW})`,
        );
      };

      await expect(insertAddress({ line1: null })).rejects.toThrow(/null value in column "address_line_1"/);
      await expect(insertAddress({ country: 'th' })).rejects.toThrow(/ck_address_country_code/);
      await insertAddress({ isDefault: true });
      await expect(insertAddress({ isDefault: true })).rejects.toThrow(/ux_address_one_default_per_user/);
      await expect(insertAddress({ isDefault: false })).resolves.toBeDefined();
    });

    it('should allow one email verification token per user, hashed and expiring', async () => {
      const user = await insertUser('verify@example.com');
      const insertToken = (hash: string): Promise<unknown> =>
        db.migrations.query(
          `INSERT INTO identity.email_verification_token (user_id, token_hash, expires_at, created_at)
           VALUES ('${user}', '${hash}', '2026-01-02T00:00:00Z', ${NOW})`,
        );

      await insertToken('h1');
      await expect(insertToken('h2')).rejects.toThrow(/ux_email_verification_token_user_id/);
      await expect(
        db.migrations.query(
          `INSERT INTO identity.email_verification_token (user_id, token_hash, created_at) VALUES ('${await insertUser('v2@example.com')}', 'h3', ${NOW})`,
        ),
      ).rejects.toThrow(/null value in column "expires_at"/);
    });

    it('should carry expiry, single-use and portal on password_reset_token, with no portal default', async () => {
      const user = await insertUser('reset@example.com');
      const cols = await db.migrations.query<Array<{ column_name: string; is_nullable: string; column_default: string | null }>>(
        `SELECT column_name, is_nullable, column_default FROM information_schema.columns
          WHERE table_schema = 'identity' AND table_name = 'password_reset_token'`,
      );
      const byName = Object.fromEntries(cols.map((c) => [c.column_name, c]));

      expect(byName['portal']).toMatchObject({ is_nullable: 'NO', column_default: null });
      expect(byName['expires_at']?.is_nullable).toBe('NO');
      expect(byName['used_at']?.is_nullable).toBe('YES');
      await expect(
        db.migrations.query(
          `INSERT INTO identity.password_reset_token (user_id, token_hash, expires_at, created_at)
           VALUES ('${user}', 'h-noportal', '2026-01-01T01:00:00Z', ${NOW})`,
        ),
      ).rejects.toThrow(/null value in column "portal"/);
      await expect(
        db.migrations.query(
          `INSERT INTO identity.password_reset_token (user_id, token_hash, portal, expires_at, created_at)
           VALUES ('${user}', 'h-ok', 'SELLER', '2026-01-01T01:00:00Z', ${NOW})`,
        ),
      ).resolves.toBeDefined();
    });
  });

  describe('cart schema (0010)', () => {
    const NOW = "'2026-01-01T00:00:00Z'";

    const insertOffer = async (): Promise<string> => {
      const category = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.category (name, slug, created_at, updated_at) VALUES ('c', 'cart-' || uuidv7(), ${NOW}, ${NOW}) RETURNING id`,
      );
      const product = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product (category_id, title, status, created_at, updated_at)
         VALUES ('${category[0]!.id}', 'p', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      const variant = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at)
         VALUES ('${product[0]!.id}', 'DEFAULT', '{}'::jsonb, ${NOW}, ${NOW}) RETURNING id`,
      );
      const offer = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at)
         VALUES (uuidv7(), '${product[0]!.id}', '${variant[0]!.id}', 'USD', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      return offer[0]!.id;
    };
    const insertCart = async (userId = 'uuidv7()'): Promise<string> => {
      const rows = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO cart.cart (user_id, created_at, updated_at) VALUES (${userId}, ${NOW}, ${NOW}) RETURNING id`,
      );
      return rows[0]!.id;
    };
    const insertItem = (cartId: string, offerId: string, quantity = 1): Promise<unknown> =>
      db.migrations.query(
        `INSERT INTO cart.cart_item (cart_id, offer_id, quantity, created_at, updated_at) VALUES ('${cartId}', '${offerId}', ${quantity}, ${NOW}, ${NOW})`,
      );

    it('should allow one cart per user', async () => {
      const user = "'019b0000-0000-7000-8000-0000000000c1'";
      await insertCart(user);

      await expect(insertCart(user)).rejects.toThrow(/ux_cart_user_id/);
      await expect(insertCart()).resolves.toBeDefined();
    });

    it('should reference the offer, never the product, and carry no price column', async () => {
      const cols = await db.migrations.query<Array<{ column_name: string }>>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'cart'`,
      );
      const names = cols.map((c) => c.column_name);
      const fk = await db.migrations.query<Array<{ ref: string }>>(
        `SELECT confrelid::regclass::text AS ref FROM pg_constraint WHERE conrelid = 'cart.cart_item'::regclass AND contype = 'f' ORDER BY 1`,
      );

      expect(names).toContain('offer_id');
      expect(names.some((c) => /price|amount|currency|total|product|variant/.test(c))).toBe(false);
      expect(fk.map((r) => r.ref).sort()).toEqual(['cart.cart', 'catalog.offer']);
    });

    it('should reject a non-positive quantity and a second line for the same offer', async () => {
      const cart = await insertCart();
      const offer = await insertOffer();

      await expect(insertItem(cart, offer, 0)).rejects.toThrow(/ck_cart_item_quantity/);
      await expect(insertItem(cart, offer, -2)).rejects.toThrow(/ck_cart_item_quantity/);
      await insertItem(cart, offer, 2);
      await expect(insertItem(cart, offer, 1)).rejects.toThrow(/ux_cart_item_cart_offer/);
      await expect(insertItem(await insertCart(), offer, 1)).resolves.toBeDefined();
    });

    it('should refuse an item for an unknown cart or offer', async () => {
      const cart = await insertCart();
      const offer = await insertOffer();
      const missing = '019b0000-0000-7000-8000-000000000000';

      await expect(insertItem(missing, offer)).rejects.toThrow(/cart_item_cart_id_fkey/);
      await expect(insertItem(cart, missing)).rejects.toThrow(/cart_item_offer_id_fkey/);
    });
  });

  describe('orders schema (0011)', () => {
    const NOW = "'2026-01-01T00:00:00Z'";

    const insertOrder = async (overrides: Record<string, string> = {}): Promise<string> => {
      const cols: Record<string, string> = {
        buyer_id: 'uuidv7()',
        currency_code: "'USD'",
        placement_outcome: "'FULLY_PLACED'",
        shipping_address_snapshot: `'{"country":"TH"}'::jsonb`,
        placed_at: NOW,
        buyer_currency_grand_total: '10',
        created_at: NOW,
        updated_at: NOW,
        ...overrides,
      };
      const rows = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO orders."order" (${Object.keys(cols).join(', ')}) VALUES (${Object.values(cols).join(', ')}) RETURNING id`,
      );
      return rows[0]!.id;
    };

    const insertFulfillment = async (orderId: string, overrides: Record<string, string> = {}): Promise<string> => {
      const cols: Record<string, string> = {
        order_id: `'${orderId}'`,
        seller_profile_id: 'uuidv7()',
        seller_name_snapshot: "'Acme'",
        currency_code: "'USD'",
        status: "'PENDING'",
        shipping_method: "'STANDARD'",
        shipping_cost: '0',
        tax_total: '0',
        total_amount: '10',
        buyer_display_currency: "'USD'",
        buyer_currency_total: '10',
        estimated_delivery_at: "'2026-01-08T00:00:00Z'",
        placed_at: NOW,
        created_at: NOW,
        updated_at: NOW,
        ...overrides,
      };
      const rows = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO orders.fulfillment (${Object.keys(cols).join(', ')}) VALUES (${Object.values(cols).join(', ')}) RETURNING id`,
      );
      return rows[0]!.id;
    };

    const insertOffer = async (): Promise<{ offerId: string; productId: string }> => {
      const category = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.category (name, slug, created_at, updated_at) VALUES ('c', 'ord-' || uuidv7(), ${NOW}, ${NOW}) RETURNING id`,
      );
      const product = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product (category_id, title, status, created_at, updated_at)
         VALUES ('${category[0]!.id}', 'p', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      const variant = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at)
         VALUES ('${product[0]!.id}', 'DEFAULT', '{}'::jsonb, ${NOW}, ${NOW}) RETURNING id`,
      );
      const offer = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at)
         VALUES (uuidv7(), '${product[0]!.id}', '${variant[0]!.id}', 'USD', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      return { offerId: offer[0]!.id, productId: product[0]!.id };
    };

    const insertItem = (fulfillmentId: string, offerId: string, productId: string, overrides: Record<string, string> = {}): Promise<unknown> => {
      const cols: Record<string, string> = {
        fulfillment_id: `'${fulfillmentId}'`,
        offer_id: `'${offerId}'`,
        product_id: `'${productId}'`,
        product_title_snapshot: "'Widget'",
        quantity: '1',
        unit_price: '10',
        currency_code: "'USD'",
        tax: '0',
        buyer_currency_unit_price: '10',
        buyer_currency_tax: '0',
        created_at: NOW,
        ...overrides,
      };
      return db.migrations.query(
        `INSERT INTO orders.fulfillment_item (${Object.keys(cols).join(', ')}) VALUES (${Object.values(cols).join(', ')})`,
      );
    };

    it('should issue ORD-, FUL- and TRK- identifiers from sequences starting at 1000', async () => {
      const orderId = await insertOrder();
      const fulfillmentId = await insertFulfillment(orderId);
      const o = await db.migrations.query<Array<{ display_id: string }>>(`SELECT display_id FROM orders."order" WHERE id = '${orderId}'`);
      const f = await db.migrations.query<Array<{ display_id: string; tracking_number: string }>>(
        `SELECT display_id, tracking_number FROM orders.fulfillment WHERE id = '${fulfillmentId}'`,
      );

      expect(o[0]?.display_id).toMatch(/^ORD-0000\d{5}$/);
      expect(f[0]?.display_id).toMatch(/^FUL-0000\d{5}$/);
      expect(f[0]?.tracking_number).toMatch(/^TRK-0000\d{5}$/);
      const first = Number(o[0]!.display_id.slice(4));
      expect(first).toBeGreaterThanOrEqual(1000);
      const second = await db.migrations.query<Array<{ display_id: string }>>(
        `SELECT display_id FROM orders."order" WHERE id = '${await insertOrder()}'`,
      );
      expect(Number(second[0]!.display_id.slice(4))).toBeGreaterThan(first);
    });

    it('should keep display ids unique and give an order no stored status column', async () => {
      const cols = await db.migrations.query<Array<{ column_name: string }>>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'orders' AND table_name = 'order'`,
      );

      expect(cols.map((c) => c.column_name)).not.toContain('status');
      await expect(insertOrder({ display_id: `(SELECT display_id FROM orders."order" LIMIT 1)` })).rejects.toThrow(/ux_order_display_id/);
    });

    it('should require the shipping address snapshot and refuse a negative grand total', async () => {
      await expect(insertOrder({ buyer_currency_grand_total: '-1' })).rejects.toThrow(/ck_order_buyer_currency_grand_total/);
      await expect(insertOrder({ shipping_address_snapshot: 'NULL' })).rejects.toThrow(/null value in column "shipping_address_snapshot"/);
    });

    it('should refuse negative money on a fulfillment and cap refund_reason at 500 characters (ADR-0022)', async () => {
      const orderId = await insertOrder();

      await expect(insertFulfillment(orderId, { shipping_cost: '-1' })).rejects.toThrow(/ck_fulfillment_shipping_cost/);
      await expect(insertFulfillment(orderId, { tax_total: '-1' })).rejects.toThrow(/ck_fulfillment_tax_total/);
      await expect(insertFulfillment(orderId, { total_amount: '-1' })).rejects.toThrow(/ck_fulfillment_total_amount/);
      await expect(insertFulfillment(orderId, { buyer_currency_total: '-1' })).rejects.toThrow(/ck_fulfillment_buyer_currency_total/);
      await expect(insertFulfillment(orderId, { refund_reason: `'${'x'.repeat(501)}'` })).rejects.toThrow(/ck_fulfillment_refund_reason/);
      await expect(insertFulfillment(orderId, { refund_reason: `'${'x'.repeat(500)}'` })).resolves.toBeDefined();
    });

    it('should snapshot unit price, currency, tax and fx rate on a fulfillment item, defaulting the rate to 1', async () => {
      const { offerId, productId } = await insertOffer();
      const fulfillmentId = await insertFulfillment(await insertOrder());

      await insertItem(fulfillmentId, offerId, productId);
      const rows = await db.migrations.query<Array<{ fx_rate_used_at_capture: string; product_id: string }>>(
        `SELECT fx_rate_used_at_capture, product_id FROM orders.fulfillment_item WHERE fulfillment_id = '${fulfillmentId}'`,
      );

      expect(rows[0]).toEqual({ fx_rate_used_at_capture: '1.00000000', product_id: productId });
      await expect(insertItem(fulfillmentId, offerId, productId, { quantity: '0' })).rejects.toThrow(/ck_fulfillment_item_quantity/);
      await expect(insertItem(fulfillmentId, offerId, productId, { unit_price: '-1' })).rejects.toThrow(/ck_fulfillment_item_unit_price/);
      await expect(insertItem(fulfillmentId, offerId, productId, { fx_rate_used_at_capture: '0' })).rejects.toThrow(/ck_fulfillment_item_fx_rate/);
      await expect(insertItem(fulfillmentId, offerId, productId, { product_id: 'NULL' })).rejects.toThrow(/null value in column "product_id"/);
    });

    it('should have no updated_at on fulfillment_item or payment_attempt (append-only)', async () => {
      const cols = await db.migrations.query<Array<{ table_name: string; column_name: string }>>(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = 'orders' AND table_name IN ('fulfillment_item', 'payment_attempt') AND column_name = 'updated_at'`,
      );

      expect(cols).toEqual([]);
    });

    it('should reference catalog.offer from a fulfillment item', async () => {
      const fulfillmentId = await insertFulfillment(await insertOrder());

      await expect(
        insertItem(fulfillmentId, '019b0000-0000-7000-8000-000000000000', '019b0000-0000-7000-8000-000000000001'),
      ).rejects.toThrow(/fulfillment_item_offer_id_fkey/);
    });

    it('should scope an idempotency key to its actor, and set the link NULL when the key is deleted (ADR-0024)', async () => {
      const actor = '019b0000-0000-7000-8000-0000000000d1';
      const insertKey = async (key: string, who = actor): Promise<string> => {
        const rows = await db.migrations.query<Array<{ id: string }>>(
          `INSERT INTO orders.idempotency_key (actor_user_id, key, request_hash, expires_at, created_at)
           VALUES ('${who}', '${key}', 'h', '2026-02-01T00:00:00Z', ${NOW}) RETURNING id`,
        );
        return rows[0]!.id;
      };
      const keyId = await insertKey('k1');
      await expect(insertKey('k1')).rejects.toThrow(/ux_idempotency_key_actor_key/);
      await expect(insertKey('k1', '019b0000-0000-7000-8000-0000000000d2')).resolves.toBeDefined();

      const orderId = await insertOrder({ idempotency_key_id: `'${keyId}'` });
      await db.migrations.query(`UPDATE orders.idempotency_key SET order_id = '${orderId}' WHERE id = '${keyId}'`);
      const fulfillmentId = await insertFulfillment(orderId);
      await db.migrations.query(
        `INSERT INTO orders.payment_attempt (fulfillment_id, provider, method, status, masked_payment_detail, amount, currency_code, idempotency_key_id, created_at)
         VALUES ('${fulfillmentId}', 'mock', 'card', 'SIMULATED_SUCCESS', '**** 4242', 10, 'USD', '${keyId}', ${NOW})`,
      );

      await db.migrations.query(`UPDATE orders.idempotency_key SET order_id = NULL WHERE id = '${keyId}'`);
      await db.migrations.query(`DELETE FROM orders.idempotency_key WHERE id = '${keyId}'`);
      const order = await db.migrations.query<Array<{ idempotency_key_id: string | null }>>(
        `SELECT idempotency_key_id FROM orders."order" WHERE id = '${orderId}'`,
      );
      const payment = await db.migrations.query<Array<{ idempotency_key_id: string | null }>>(
        `SELECT idempotency_key_id FROM orders.payment_attempt WHERE fulfillment_id = '${fulfillmentId}'`,
      );
      expect(order[0]?.idempotency_key_id).toBeNull();
      expect(payment[0]?.idempotency_key_id).toBeNull();
    });

    it('should let an idempotency key point at its order, and refuse an unknown order', async () => {
      await expect(
        db.migrations.query(
          `INSERT INTO orders.idempotency_key (actor_user_id, key, request_hash, order_id, expires_at, created_at)
           VALUES (uuidv7(), 'k-missing', 'h', '019b0000-0000-7000-8000-000000000000', '2026-02-01T00:00:00Z', ${NOW})`,
        ),
      ).rejects.toThrow(/fk_idempotency_key_order/);
    });

    it('should ship partial indexes on the nullable idempotency_key_id links', async () => {
      const defs = await db.migrations.query<Array<{ indexname: string; indexdef: string }>>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'orders' AND indexname LIKE '%idempotency_key_id'`,
      );

      expect(defs.map((d) => d.indexname).sort()).toEqual(['ix_order_idempotency_key_id', 'ix_payment_attempt_idempotency_key_id']);
      for (const d of defs) {
        expect(d.indexdef).toMatch(/WHERE \(?idempotency_key_id IS NOT NULL/);
      }
    });
  });

  describe('notifications schema (0012)', () => {
    const NOW = "'2026-01-01T00:00:00Z'";

    const insertNotification = (recipient: string, event: string, readAt: string | null = null): Promise<unknown> =>
      db.migrations.query(
        `INSERT INTO notifications.in_app_notification (recipient_user_id, type, payload, source_event_id, read_at, created_at)
         VALUES ('${recipient}', 'KYC_SUBMITTED', '{}'::jsonb, '${event}', ${readAt ? `'${readAt}'` : 'NULL'}, ${NOW})`,
      );

    // Written out here on purpose: the CI checkout has no sibling document repo to read.
    const TEMPLATE_KEYS = [
      'ET-01', 'ET-02', 'ET-03', 'ET-04', 'ET-05', 'ET-06', 'ET-07', 'ET-08', 'ET-09', 'ET-10', 'ET-11', 'ET-12',
      'ET-13', 'ET-13b', 'ET-14', 'ET-15', 'ET-16', 'ET-17', 'ET-18-BUYER', 'ET-18-SELLER', 'ET-19', 'ET-20', 'ET-21',
    ];

    it('should seed one template row for every ET id in the email template spec, ET-18 as buyer and seller variants', async () => {
      const rows = await db.migrations.query<Array<{ template_key: string }>>('SELECT template_key FROM notifications.email_template ORDER BY 1');

      expect(rows.map((r) => r.template_key).sort()).toEqual([...TEMPLATE_KEYS].sort());
    });

    it('should cover every ET id in the spec file when the sibling document repo is checked out', () => {
      const specPath = join(__dirname, '..', '..', 'aliceut-ecom-document', 'phase-1', 'requirements', 'user-stories', 'email-templates.md');
      if (!existsSync(specPath)) {
        return;
      }
      const specIds = [...readFileSync(specPath, 'utf8').matchAll(/^## (ET-\d+b?) /gm)].map((m) => m[1]!);
      const expected = specIds.flatMap((id) => (id === 'ET-18' ? ['ET-18-BUYER', 'ET-18-SELLER'] : [id]));

      expect([...expected].sort()).toEqual([...TEMPLATE_KEYS].sort());
    });

    it('should seed every template with a subject, an HTML body and a plain-text body', async () => {
      const rows = await db.migrations.query<Array<{ template_key: string; subject: string; body_html: string; body_text: string }>>(
        'SELECT template_key, subject, body_html, body_text FROM notifications.email_template',
      );

      for (const r of rows) {
        expect([r.template_key, r.subject.length > 0, r.body_html.length > 0, r.body_text.length > 0]).toEqual([r.template_key, true, true, true]);
        expect(r.body_html).toContain('<div');
      }
    });

    it('should keep Handlebars expressions intact and escape markup in the HTML body only', async () => {
      const rows = await db.migrations.query<Array<{ subject: string; body_html: string; body_text: string }>>(
        `SELECT subject, body_html, body_text FROM notifications.email_template WHERE template_key = 'ET-09'`,
      );

      expect(rows[0]?.subject).toContain('{{listings_count}}');
      expect(rows[0]?.body_text).toContain('{{');
      expect(rows[0]?.body_html).toContain('{{');
      expect(rows[0]?.body_html).not.toMatch(/<(?!\/?div)/);
    });

    it('should keep template_key unique', async () => {
      await expect(
        db.migrations.query(
          `INSERT INTO notifications.email_template (template_key, subject, body_html, body_text, created_at, updated_at)
           VALUES ('ET-01', 's', 'h', 't', ${NOW}, ${NOW})`,
        ),
      ).rejects.toThrow(/ux_email_template_template_key/);
    });

    it('should make in_app_notification unique per (recipient, event), so one event can fan out to several recipients', async () => {
      const event = '019b0000-0000-7000-8000-0000000000e1';
      await insertNotification('019b0000-0000-7000-8000-0000000000f1', event);

      await expect(insertNotification('019b0000-0000-7000-8000-0000000000f1', event)).rejects.toThrow(/ux_in_app_notification_recipient_event/);
      await expect(insertNotification('019b0000-0000-7000-8000-0000000000f2', event)).resolves.toBeDefined();
    });

    it('should index only unread rows for the badge count, and let a read row leave the index', async () => {
      const defs = await db.migrations.query<Array<{ indexdef: string }>>(
        `SELECT indexdef FROM pg_indexes WHERE schemaname = 'notifications' AND indexname = 'ix_in_app_notification_unread'`,
      );
      const recipient = '019b0000-0000-7000-8000-0000000000f3';
      await insertNotification(recipient, '019b0000-0000-7000-8000-0000000000e2');
      await insertNotification(recipient, '019b0000-0000-7000-8000-0000000000e3', '2026-01-02T00:00:00Z');
      const unread = await db.migrations.query<Array<{ n: string }>>(
        `SELECT count(*) AS n FROM notifications.in_app_notification WHERE recipient_user_id = '${recipient}' AND read_at IS NULL`,
      );

      expect(defs[0]?.indexdef).toMatch(/\(recipient_user_id, read_at\) WHERE \(?read_at IS NULL/);
      expect(unread[0]?.n).toBe('1');
    });

    it('should stage digest rows on a BIGSERIAL key, default created_at, and index (seller_profile_id, removed_at)', async () => {
      const insert = (): Promise<Array<{ id: string; created_at: Date }>> =>
        db.migrations.query(
          `INSERT INTO notifications.pending_listing_removal_digest (seller_profile_id, product_title, removal_category, removal_reason_text, removed_at)
           VALUES (uuidv7(), 'Widget', 'IP_VIOLATION', 'copied listing', ${NOW}) RETURNING id, created_at`,
        );
      const first = await insert();
      const second = await insert();
      const col = await db.migrations.query<Array<{ data_type: string }>>(
        `SELECT data_type FROM information_schema.columns WHERE table_schema = 'notifications' AND table_name = 'pending_listing_removal_digest' AND column_name = 'id'`,
      );
      const idx = await db.migrations.query<Array<{ indexdef: string }>>(
        `SELECT indexdef FROM pg_indexes WHERE schemaname = 'notifications' AND indexname = 'ix_pending_listing_removal_digest_seller_removed'`,
      );

      expect(col[0]?.data_type).toBe('bigint');
      expect(Number(second[0]!.id)).toBeGreaterThan(Number(first[0]!.id));
      expect(first[0]?.created_at).toBeInstanceOf(Date);
      expect(idx[0]?.indexdef).toMatch(/\(seller_profile_id, removed_at\)/);
    });
  });

  describe('admin schema (0013)', () => {
    const NOW = "'2026-01-01T00:00:00Z'";

    const insertOffer = async (): Promise<string> => {
      const category = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.category (name, slug, created_at, updated_at) VALUES ('c', 'adm-' || uuidv7(), ${NOW}, ${NOW}) RETURNING id`,
      );
      const product = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product (category_id, title, status, created_at, updated_at)
         VALUES ('${category[0]!.id}', 'p', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      const variant = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at)
         VALUES ('${product[0]!.id}', 'DEFAULT', '{}'::jsonb, ${NOW}, ${NOW}) RETURNING id`,
      );
      const offer = await db.migrations.query<Array<{ id: string }>>(
        `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at)
         VALUES (uuidv7(), '${product[0]!.id}', '${variant[0]!.id}', 'USD', 'FLAGGED', ${NOW}, ${NOW}) RETURNING id`,
      );
      return offer[0]!.id;
    };

    const insertCase = (offerId: string, opts: { decision?: string | null; removalCategory?: string | null; terms?: string | null } = {}): Promise<unknown> => {
      const { decision = null, removalCategory = null, terms = null } = opts;
      const lit = (v: string | null): string => (v === null ? 'NULL' : `'${v}'`);
      return db.migrations.query(
        `INSERT INTO admin.moderation_case (offer_id, source, reason, matched_terms, status, decision, removal_category, created_at, updated_at)
         VALUES ('${offerId}', 'KEYWORD_MATCH', 'matched', ${terms ? `ARRAY['${terms}']` : 'NULL'}, 'OPEN', ${lit(decision)}, ${lit(removalCategory)}, ${NOW}, ${NOW})`,
      );
    };

    const insertTerm = (term: string, matchType = 'WORD', enforcement: string | null = 'BLOCK'): Promise<unknown> =>
      db.migrations.query(
        `INSERT INTO admin.keyword_blocklist (term, match_type, ${enforcement ? 'enforcement, ' : ''}category, created_by)
         VALUES ('${term}', '${matchType}', ${enforcement ? `'${enforcement}', ` : ''}'WEAPONS', uuidv7())`,
      );

    it('should require removal_category exactly when the decision is REMOVE', async () => {
      const offer = await insertOffer();

      await expect(insertCase(offer)).resolves.toBeDefined();
      await expect(insertCase(offer, { decision: 'REMOVE', removalCategory: 'IP_VIOLATION' })).resolves.toBeDefined();
      await expect(insertCase(offer, { decision: 'DISMISS' })).resolves.toBeDefined();
      await expect(insertCase(offer, { decision: 'REMOVE' })).rejects.toThrow(/ck_moderation_case_removal_category/);
      await expect(insertCase(offer, { decision: 'DISMISS', removalCategory: 'OTHER' })).rejects.toThrow(/ck_moderation_case_removal_category/);
    });

    it('should refuse a removal category on an undecided case, where a plain = comparison would pass a NULL', async () => {
      const offer = await insertOffer();

      await expect(insertCase(offer, { decision: null, removalCategory: 'OTHER' })).rejects.toThrow(/ck_moderation_case_removal_category/);
    });

    it('should hold matched terms as a text array and reference the offer', async () => {
      const offer = await insertOffer();
      await insertCase(offer, { terms: 'knife' });
      const rows = await db.migrations.query<Array<{ matched_terms: string[] | null }>>(
        `SELECT matched_terms FROM admin.moderation_case WHERE offer_id = '${offer}' AND matched_terms IS NOT NULL`,
      );

      expect(rows[0]?.matched_terms).toEqual(['knife']);
      await expect(insertCase('019b0000-0000-7000-8000-000000000000')).rejects.toThrow(/moderation_case_offer_id_fkey/);
    });

    it('should ship the moderation queue index on (status, created_at, id)', async () => {
      const defs = await db.migrations.query<Array<{ indexdef: string }>>(
        `SELECT indexdef FROM pg_indexes WHERE schemaname = 'admin' AND indexname = 'ix_moderation_case_queue'`,
      );

      expect(defs[0]?.indexdef).toMatch(/\(status, created_at, id\)/);
    });

    it('should carry independent enforcement and match_type columns, both required with no default', async () => {
      const cols = await db.migrations.query<Array<{ column_name: string; is_nullable: string; column_default: string | null }>>(
        `SELECT column_name, is_nullable, column_default FROM information_schema.columns
          WHERE table_schema = 'admin' AND table_name = 'keyword_blocklist' AND column_name IN ('enforcement', 'match_type')`,
      );

      expect(cols).toHaveLength(2);
      for (const c of cols) {
        expect(c).toMatchObject({ is_nullable: 'NO', column_default: null });
      }
      await expect(insertTerm('knife', 'WORD', null)).rejects.toThrow(/null value in column "enforcement"/);
      await expect(insertTerm('bat', 'SUBSTRING', 'FLAG')).resolves.toBeDefined();
      await expect(insertTerm('gun', 'REGEX', 'BLOCK')).resolves.toBeDefined();
    });

    it('should key the blocklist on a BIGSERIAL, default is_active and the timestamps, and keep (term, match_type) unique', async () => {
      await insertTerm('dup');
      const rows = await db.migrations.query<Array<{ id: string; is_active: boolean; created_at: Date; updated_at: Date }>>(
        `SELECT id, is_active, created_at, updated_at FROM admin.keyword_blocklist WHERE term = 'dup'`,
      );
      const col = await db.migrations.query<Array<{ data_type: string }>>(
        `SELECT data_type FROM information_schema.columns WHERE table_schema = 'admin' AND table_name = 'keyword_blocklist' AND column_name = 'id'`,
      );

      expect(col[0]?.data_type).toBe('bigint');
      expect(rows[0]?.is_active).toBe(true);
      expect(rows[0]?.created_at).toBeInstanceOf(Date);
      await expect(insertTerm('dup')).rejects.toThrow(/ux_keyword_blocklist_term_match_type/);
      await expect(insertTerm('dup', 'SUBSTRING')).resolves.toBeDefined();
    });

    it('should require created_by on every blocklist term', async () => {
      await expect(
        db.migrations.query(`INSERT INTO admin.keyword_blocklist (term, match_type, enforcement, category) VALUES ('x', 'WORD', 'BLOCK', 'OTHER')`),
      ).rejects.toThrow(/null value in column "created_by"/);
    });
  });

  describe('cross-schema references and guards (0014)', () => {
    const NOW = "'2026-01-01T00:00:00Z'";

    beforeAll(async () => {
      // The per-module tests above left rows with placeholder ids for the tables they point at, which
      // the new references rightly reject. Start from empty tables; the seeded reference rows survive.
      await db.migrations.query(
        `TRUNCATE catalog.category, catalog.product, catalog.product_variant, catalog.product_image, catalog.offer,
                  pricing.offer_price, inventory.stock, inventory.stock_reservation, cart.cart, cart.cart_item,
                  seller.seller_profile, seller.kyc_application, identity."user", identity.oauth_identity, identity.refresh_session,
                  identity.address, identity.email_verification_token, identity.password_reset_token, pricing.fx_rate,
                  orders."order", orders.fulfillment, orders.fulfillment_item, orders.payment_attempt, orders.idempotency_key,
                  notifications.in_app_notification, notifications.pending_listing_removal_digest,
                  admin.moderation_case, admin.keyword_blocklist CASCADE`,
      );
      await db.migrations.runMigrations();
    });

    const one = async (sql: string): Promise<string> => (await db.migrations.query<Array<{ id: string }>>(sql))[0]!.id;
    const newUser = (email: string): Promise<string> =>
      one(
        `INSERT INTO identity."user" (email, full_name, account_type, status, created_at, updated_at)
         VALUES ('${email}', 'U', 'B2C', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
    const newSeller = async (email: string): Promise<string> =>
      one(
        `INSERT INTO seller.seller_profile (user_id, business_name, tax_id, address_line_1, city, postal_code, country_code, kyc_status, created_at, updated_at)
         VALUES ('${await newUser(email)}', 'Acme', 'T', '1 St', 'BKK', '10110', 'TH', 'APPROVED', ${NOW}, ${NOW}) RETURNING id`,
      );
    const newOffer = async (sellerId: string, currency = 'USD'): Promise<{ offerId: string; productId: string }> => {
      const category = await one(`INSERT INTO catalog.category (name, slug, created_at, updated_at) VALUES ('c', 'x-' || uuidv7(), ${NOW}, ${NOW}) RETURNING id`);
      const productId = await one(
        `INSERT INTO catalog.product (category_id, title, status, created_at, updated_at) VALUES ('${category}', 'p', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      const variant = await one(
        `INSERT INTO catalog.product_variant (product_id, sku, attributes, created_at, updated_at) VALUES ('${productId}', 'DEFAULT', '{}'::jsonb, ${NOW}, ${NOW}) RETURNING id`,
      );
      const offerId = await one(
        `INSERT INTO catalog.offer (seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at)
         VALUES ('${sellerId}', '${productId}', '${variant}', '${currency}', 'ACTIVE', ${NOW}, ${NOW}) RETURNING id`,
      );
      return { offerId, productId };
    };
    const orderSql = (buyer: string, id: string): string =>
      `INSERT INTO orders."order" (id, buyer_id, currency_code, placement_outcome, shipping_address_snapshot, placed_at, buyer_currency_grand_total, created_at, updated_at)
       VALUES ('${id}', '${buyer}', 'USD', 'FULLY_PLACED', '{}'::jsonb, ${NOW}, 10, ${NOW}, ${NOW})`;
    const fulfillmentSql = (orderId: string, seller: string, id: string): string =>
      `INSERT INTO orders.fulfillment (id, order_id, seller_profile_id, seller_name_snapshot, currency_code, status, shipping_method, shipping_cost, tax_total, total_amount,
         buyer_display_currency, buyer_currency_total, estimated_delivery_at, placed_at, created_at, updated_at)
       VALUES ('${id}', '${orderId}', '${seller}', 'Acme', 'USD', 'PENDING', 'STANDARD', 0, 0, 10, 'USD', 10, '2026-01-08T00:00:00Z', ${NOW}, ${NOW}, ${NOW})`;
    const placeOrder = async (buyer: string, seller: string): Promise<{ orderId: string; fulfillmentId: string }> => {
      const orderId = await one(`SELECT uuidv7() AS id`);
      const fulfillmentId = await one(`SELECT uuidv7() AS id`);
      await db.migrations.transaction(async (m) => {
        await m.query(orderSql(buyer, orderId));
        await m.query(fulfillmentSql(orderId, seller, fulfillmentId));
      });
      return { orderId, fulfillmentId };
    };

    it('should create exactly the cross-schema references the ERD permits, and no others', async () => {
      const rows = await db.migrations.query<Array<{ edge: string }>>(
        `SELECT DISTINCT cl.relnamespace::regnamespace || '.' || cl.relname || '.' || a.attname || ' -> ' || fn.nspname || '.' || fc.relname AS edge
           FROM pg_constraint c
           JOIN pg_class cl ON cl.oid = c.conrelid
           JOIN pg_class fc ON fc.oid = c.confrelid
           JOIN pg_namespace fn ON fn.oid = fc.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
          WHERE c.contype = 'f' AND cl.relnamespace <> fc.relnamespace`,
      );

      expect(rows.map((r) => r.edge).sort()).toEqual(
        [
          'admin.keyword_blocklist.created_by -> identity.user',
          'admin.moderation_case.decided_by_user_id -> identity.user',
          'admin.moderation_case.offer_id -> catalog.offer',
          'cart.cart.user_id -> identity.user',
          'cart.cart_item.offer_id -> catalog.offer',
          'catalog.offer.native_currency_code -> pricing.currency',
          'catalog.offer.seller_profile_id -> seller.seller_profile',
          'catalog.product.created_by_seller_id -> seller.seller_profile',
          'identity.user.preferred_currency -> pricing.currency',
          'inventory.stock.offer_id -> catalog.offer',
          'inventory.stock_reservation.fulfillment_id -> orders.fulfillment',
          'inventory.stock_reservation.order_id -> orders.order',
          'notifications.in_app_notification.recipient_user_id -> identity.user',
          'notifications.pending_listing_removal_digest.seller_profile_id -> seller.seller_profile',
          'orders.fulfillment.buyer_display_currency -> pricing.currency',
          'orders.fulfillment.currency_code -> pricing.currency',
          'orders.fulfillment.seller_profile_id -> seller.seller_profile',
          'orders.fulfillment_item.offer_id -> catalog.offer',
          'orders.idempotency_key.actor_user_id -> identity.user',
          'orders.order.buyer_id -> identity.user',
          'orders.order.currency_code -> pricing.currency',
          'pricing.offer_price.offer_id -> catalog.offer',
          'seller.kyc_application.reviewer_user_id -> identity.user',
          'seller.seller_profile.user_id -> identity.user',
        ].sort(),
      );
    });

    it('should reject an offer for an unknown seller or a currency outside pricing.currency', async () => {
      const seller = await newSeller('ref-seller@example.com');

      await expect(newOffer('019b0000-0000-7000-8000-000000000000')).rejects.toThrow(/fk_offer_seller_profile/);
      await expect(newOffer(seller, 'EUR')).rejects.toThrow(/fk_offer_native_currency/);
      await expect(newOffer(seller, 'JPY')).resolves.toBeDefined();
    });

    it('should reject a seller profile, cart and order for an unknown user', async () => {
      const missing = '019b0000-0000-7000-8000-000000000000';

      await expect(
        db.migrations.query(
          `INSERT INTO seller.seller_profile (user_id, business_name, tax_id, address_line_1, city, postal_code, country_code, kyc_status, created_at, updated_at)
           VALUES ('${missing}', 'A', 'T', 'L', 'C', 'P', 'TH', 'PENDING_KYC', ${NOW}, ${NOW})`,
        ),
      ).rejects.toThrow(/fk_seller_profile_user/);
      await expect(db.migrations.query(`INSERT INTO cart.cart (user_id, created_at, updated_at) VALUES ('${missing}', ${NOW}, ${NOW})`)).rejects.toThrow(/fk_cart_user/);
      await expect(db.migrations.query(orderSql(missing, '019b0000-0000-7000-8000-0000000000a1'))).rejects.toThrow(/fk_order_buyer/);
    });

    it('should reject a reservation for an unknown order or fulfillment', async () => {
      const seller = await newSeller('res-seller@example.com');
      const { offerId, productId } = await newOffer(seller);
      await db.migrations.query(
        `INSERT INTO inventory.stock (offer_id, product_id, on_hand_qty, created_at, updated_at) VALUES ('${offerId}', '${productId}', 5, ${NOW}, ${NOW})`,
      );
      const reserve = (orderId: string, fulfillmentId: string | null): Promise<unknown> =>
        db.migrations.query(
          `INSERT INTO inventory.stock_reservation (offer_id, order_id, fulfillment_id, quantity, status, expires_at, created_at, updated_at)
           VALUES ('${offerId}', '${orderId}', ${fulfillmentId ? `'${fulfillmentId}'` : 'NULL'}, 1, 'ACTIVE', '2026-01-01T00:15:00Z', ${NOW}, ${NOW})`,
        );
      const { orderId, fulfillmentId } = await placeOrder(await newUser('res-buyer@example.com'), seller);

      await expect(reserve('019b0000-0000-7000-8000-000000000000', null)).rejects.toThrow(/fk_stock_reservation_order/);
      await expect(reserve(orderId, '019b0000-0000-7000-8000-000000000000')).rejects.toThrow(/fk_stock_reservation_fulfillment/);
      await expect(reserve(orderId, fulfillmentId)).resolves.toBeDefined();
    });

    it('should refuse an order that commits without a fulfillment (a checkout where no group succeeded)', async () => {
      const buyer = await newUser('nofulfil-buyer@example.com');
      const orderId = await one('SELECT uuidv7() AS id');

      await expect(
        db.migrations.transaction(async (m) => {
          await m.query(orderSql(buyer, orderId));
        }),
      ).rejects.toThrow(/has no fulfillment/);
      const left = await db.migrations.query<Array<{ n: string }>>(`SELECT count(*) AS n FROM orders."order" WHERE id = '${orderId}'`);
      expect(left[0]?.n).toBe('0');
    });

    it('should accept an order and its fulfillments inserted in one transaction', async () => {
      const buyer = await newUser('placed-buyer@example.com');
      const seller = await newSeller('placed-seller@example.com');

      await expect(placeOrder(buyer, seller)).resolves.toMatchObject({ orderId: expect.any(String) as string });
    });

    it('should never delete an order, fulfillment, line item or payment attempt', async () => {
      const seller = await newSeller('nodelete-seller@example.com');
      const { orderId, fulfillmentId } = await placeOrder(await newUser('nodelete-buyer@example.com'), seller);
      const { offerId, productId } = await newOffer(seller);
      await db.migrations.query(
        `INSERT INTO orders.fulfillment_item (fulfillment_id, offer_id, product_id, product_title_snapshot, quantity, unit_price, currency_code, tax, buyer_currency_unit_price, buyer_currency_tax, created_at)
         VALUES ('${fulfillmentId}', '${offerId}', '${productId}', 'W', 1, 10, 'USD', 0, 10, 0, ${NOW})`,
      );
      await db.migrations.query(
        `INSERT INTO orders.payment_attempt (fulfillment_id, provider, method, status, masked_payment_detail, amount, currency_code, created_at)
         VALUES ('${fulfillmentId}', 'mock', 'card', 'SIMULATED_SUCCESS', '**** 4242', 10, 'USD', ${NOW})`,
      );

      await expect(db.migrations.query(`DELETE FROM orders.payment_attempt WHERE fulfillment_id = '${fulfillmentId}'`)).rejects.toThrow(/never deleted/);
      await expect(db.migrations.query(`DELETE FROM orders.fulfillment_item WHERE fulfillment_id = '${fulfillmentId}'`)).rejects.toThrow(/never deleted/);
      await expect(db.migrations.query(`DELETE FROM orders.fulfillment WHERE id = '${fulfillmentId}'`)).rejects.toThrow(/never deleted/);
      await expect(db.migrations.query(`DELETE FROM orders."order" WHERE id = '${orderId}'`)).rejects.toThrow(/never deleted/);
    });

    it('should never update a fulfillment item, and change only state columns on a fulfillment', async () => {
      const seller = await newSeller('immutable-seller@example.com');
      const { fulfillmentId } = await placeOrder(await newUser('immutable-buyer@example.com'), seller);
      const { offerId, productId } = await newOffer(seller);
      await db.migrations.query(
        `INSERT INTO orders.fulfillment_item (fulfillment_id, offer_id, product_id, product_title_snapshot, quantity, unit_price, currency_code, tax, buyer_currency_unit_price, buyer_currency_tax, created_at)
         VALUES ('${fulfillmentId}', '${offerId}', '${productId}', 'W', 1, 10, 'USD', 0, 10, 0, ${NOW})`,
      );

      await expect(db.migrations.query(`UPDATE orders.fulfillment_item SET unit_price = 1 WHERE fulfillment_id = '${fulfillmentId}'`)).rejects.toThrow(/captured snapshot/);
      await expect(db.migrations.query(`UPDATE orders.fulfillment SET total_amount = 1 WHERE id = '${fulfillmentId}'`)).rejects.toThrow(/captured snapshot/);
      await expect(db.migrations.query(`UPDATE orders.fulfillment SET buyer_currency_total = 1 WHERE id = '${fulfillmentId}'`)).rejects.toThrow(/captured snapshot/);
      await expect(db.migrations.query(`UPDATE orders.fulfillment SET seller_name_snapshot = 'Other' WHERE id = '${fulfillmentId}'`)).rejects.toThrow(/captured snapshot/);
      await expect(
        db.migrations.query(`UPDATE orders.fulfillment SET status = 'SHIPPED', shipped_at = now(), updated_at = now() WHERE id = '${fulfillmentId}'`),
      ).resolves.toBeDefined();
      await expect(
        db.migrations.query(`UPDATE orders.fulfillment SET status = 'REFUNDED', refunded_at = now(), refund_reason = 'late', updated_at = now() WHERE id = '${fulfillmentId}'`),
      ).resolves.toBeDefined();
    });

    it('should keep the order snapshot immutable but let an expiring idempotency key null its link (ADR-0024)', async () => {
      const buyer = await newUser('idem-buyer@example.com');
      const seller = await newSeller('idem-seller@example.com');
      const keyId = await one(
        `INSERT INTO orders.idempotency_key (actor_user_id, key, request_hash, expires_at, created_at)
         VALUES ('${buyer}', 'k-1', 'h', '2026-02-01T00:00:00Z', ${NOW}) RETURNING id`,
      );
      const orderId = await one('SELECT uuidv7() AS id');
      await db.migrations.transaction(async (m) => {
        await m.query(orderSql(buyer, orderId));
        await m.query(fulfillmentSql(orderId, seller, await one('SELECT uuidv7() AS id')));
        await m.query(`UPDATE orders."order" SET idempotency_key_id = '${keyId}' WHERE id = '${orderId}'`);
      });

      await expect(db.migrations.query(`UPDATE orders."order" SET buyer_currency_grand_total = 1 WHERE id = '${orderId}'`)).rejects.toThrow(/captured snapshot/);
      await expect(db.migrations.query(`UPDATE orders."order" SET placement_outcome = 'PARTIALLY_PLACED' WHERE id = '${orderId}'`)).rejects.toThrow(/captured snapshot/);
      await db.migrations.query(`DELETE FROM orders.idempotency_key WHERE id = '${keyId}'`);
      const rows = await db.migrations.query<Array<{ idempotency_key_id: string | null }>>(`SELECT idempotency_key_id FROM orders."order" WHERE id = '${orderId}'`);
      expect(rows[0]?.idempotency_key_id).toBeNull();
    });
  });

  describe('retention and cleanup indexes (0015)', () => {
    const indexDef = async (schema: string, name: string): Promise<string | undefined> => {
      const rows = await db.migrations.query<Array<{ indexdef: string }>>(
        `SELECT indexdef FROM pg_indexes WHERE schemaname = '${schema}' AND indexname = '${name}'`,
      );
      return rows[0]?.indexdef;
    };

    // One entry per cleanup job in cleanup-jobs.md: the column its predicate filters on and, where the
    // predicate is a status or null test, the partial-index condition that makes the index small.
    const JOB_INDEXES: Array<{ job: string; schema: string; index: string; columns: RegExp; where?: RegExp }> = [
      { job: 'refresh_session revoked arm', schema: 'identity', index: 'ix_refresh_revoked_at', columns: /\(revoked_at\)/, where: /WHERE \(?revoked_at IS NOT NULL/ },
      { job: 'refresh_session lapsed arm', schema: 'identity', index: 'ix_refresh_lapsed_expires_at', columns: /\(expires_at\)/, where: /WHERE \(?revoked_at IS NULL/ },
      { job: 'logout-all and family revocation (live sessions of one user, 0016)', schema: 'identity', index: 'ix_refresh_session_user_active', columns: /\(user_id\)/, where: /WHERE \(?revoked_at IS NULL/ },
      { job: 'refresh_session replaced_by FK probe', schema: 'identity', index: 'ix_refresh_replaced_by', columns: /\(replaced_by_id\)/, where: /WHERE \(?replaced_by_id IS NOT NULL/ },
      { job: 'email_verification_token', schema: 'identity', index: 'ix_email_verification_token_expires_at', columns: /\(expires_at\)/ },
      { job: 'password_reset_token', schema: 'identity', index: 'ix_password_reset_token_expires_at', columns: /\(expires_at\)/ },
      { job: 'expire-stock-reservations', schema: 'inventory', index: 'ix_stock_reservation_expiry', columns: /\(expires_at\)/, where: /ACTIVE.*fulfillment_id IS NULL/ },
      { job: 'cleanup-old-stock-reservations', schema: 'inventory', index: 'ix_stock_reservation_terminal_updated_at', columns: /\(updated_at\)/, where: /EXPIRED.*CONSUMED.*RELEASED/ },
      { job: 'idempotency_key', schema: 'orders', index: 'ix_idempotency_key_expires_at', columns: /\(expires_at\)/ },
      { job: 'order.idempotency_key_id FK probe', schema: 'orders', index: 'ix_order_idempotency_key_id', columns: /\(idempotency_key_id\)/, where: /WHERE \(?idempotency_key_id IS NOT NULL/ },
      { job: 'payment_attempt.idempotency_key_id FK probe', schema: 'orders', index: 'ix_payment_attempt_idempotency_key_id', columns: /\(idempotency_key_id\)/, where: /WHERE \(?idempotency_key_id IS NOT NULL/ },
      { job: 'outbox PUBLISHED retention', schema: 'platform', index: 'ix_outbox_event_published_at', columns: /\(published_at\)/, where: /PUBLISHED/ },
      { job: 'outbox FAILED retention', schema: 'platform', index: 'ix_outbox_event_failed', columns: /\(updated_at\)/, where: /FAILED/ },
      { job: 'processed_event', schema: 'platform', index: 'ix_processed_event_processed_at', columns: /\(processed_at\)/ },
      { job: 'read in-app notifications', schema: 'notifications', index: 'ix_in_app_notification_read_at', columns: /\(read_at\)/, where: /WHERE \(?read_at IS NOT NULL/ },
      { job: 'seller suspension expiry', schema: 'seller', index: 'ix_seller_profile_suspension_expiry', columns: /\(suspended_until\)/, where: /SUSPENDED.*suspended_until IS NOT NULL/ },
    ];

    it.each(JOB_INDEXES)('should have a supporting index for $job', async ({ schema, index, columns, where }) => {
      const def = await indexDef(schema, index);

      expect(def).toBeDefined();
      expect(def).toMatch(columns);
      if (where) {
        expect(def).toMatch(where);
      }
    });

    it('should drop the created_at index on in_app_notification, which no documented predicate uses', async () => {
      expect(await indexDef('notifications', 'ix_in_app_notification_created_at')).toBeUndefined();
    });

    it('should let the planner use the read_at index for the retention delete', async () => {
      await db.migrations.query('SET enable_seqscan = off');
      const plan = await db.migrations.query<Array<{ 'QUERY PLAN': string }>>(
        `EXPLAIN SELECT id FROM notifications.in_app_notification WHERE read_at IS NOT NULL AND read_at < now() - interval '30 days' LIMIT 100`,
      );
      await db.migrations.query('RESET enable_seqscan');

      expect(plan.map((r) => r['QUERY PLAN']).join('\n')).toMatch(/ix_in_app_notification_read_at/);
    });

    it('should let the planner use the terminal-status index for the stock reservation retention delete', async () => {
      await db.migrations.query('SET enable_seqscan = off');
      const plan = await db.migrations.query<Array<{ 'QUERY PLAN': string }>>(
        `EXPLAIN SELECT id FROM inventory.stock_reservation WHERE status IN ('EXPIRED', 'CONSUMED', 'RELEASED') AND updated_at < now() - interval '30 days' LIMIT 100`,
      );
      await db.migrations.query('RESET enable_seqscan');

      expect(plan.map((r) => r['QUERY PLAN']).join('\n')).toMatch(/ix_stock_reservation_terminal_updated_at/);
    });
  });

  it('should revert all migrations newest-first, apply again and revert again (idempotent downs)', async () => {
    const count = loadPhase1MigrationClasses().length;
    for (let i = 0; i < count; i += 1) {
      await db.migrations.undoLastMigration();
    }
    const left = await db.migrations.query<Array<{ nspname: string }>>(
      `SELECT nspname FROM pg_namespace WHERE nspname IN ('identity','platform','admin')`,
    );
    expect(left).toEqual([]);

    await db.migrations.runMigrations();
    expect(await db.migrations.showMigrations()).toBe(false);

    // Down scripts are idempotent: running one a second time against the reverted state does not fail.
    for (let i = 0; i < count; i += 1) {
      await db.migrations.undoLastMigration();
    }
    for (const file of readdirSync(DIR).filter((f) => f.endsWith('.down.sql')).sort().reverse()) {
      if (file.startsWith('0001')) {
        continue; // extension drop is its own idempotency (IF EXISTS) and is covered by the loop above
      }
      await expect(db.migrations.query(readFileSync(join(DIR, file), 'utf8'))).resolves.not.toThrow();
    }
  });
});
