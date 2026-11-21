import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadPhase1MigrationClasses, startTestDatabase, type TestDatabase } from './test-db';

const DIR = join(__dirname, '..', 'migrations', 'phase-1');

// Mirrors data-model-erd.md 4. Written out here on purpose: the test is the spec's second reader.
const ERD_ENUMS: Record<string, string[]> = {
  'identity.account_type': ['B2C', 'B2B'],
  'identity.user_status': ['ACTIVE', 'SUSPENDED', 'BANNED'],
  'identity.oauth_provider': ['GOOGLE', 'FACEBOOK'],
  'identity.portal_type': ['BUYER', 'SELLER', 'ADMIN'],
  'catalog.product_status': ['ACTIVE', 'REMOVED'],
  'catalog.offer_status': ['ACTIVE', 'INACTIVE', 'REMOVED', 'FLAGGED'],
  'pricing.price_type': ['LIST', 'SALE'],
  'inventory.reservation_status': ['ACTIVE', 'CONSUMED', 'RELEASED', 'EXPIRED'],
  'orders.placement_outcome': ['FULLY_PLACED', 'PARTIALLY_PLACED'],
  'orders.fulfillment_status': ['PENDING', 'SHIPPED', 'DELIVERED', 'REFUNDED', 'CANCELLED'],
  'orders.payment_status': ['SIMULATED_SUCCESS', 'SIMULATED_FAILURE'],
  'seller.seller_kyc_status': ['PENDING_KYC', 'APPROVED', 'REJECTED'],
  'seller.seller_suspension_status': ['ACTIVE', 'SUSPENDED'],
  'seller.kyc_status': ['PENDING', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'],
  'admin.moderation_status': ['OPEN', 'RESOLVED', 'DISMISSED'],
  'admin.moderation_decision': ['REMOVE', 'DISMISS'],
  'admin.moderation_source': ['KEYWORD_MATCH', 'PROHIBITED_CATEGORY', 'ADMIN_MANUAL'],
  'admin.removal_category': ['PROHIBITED_CATEGORY', 'IP_VIOLATION', 'MISLEADING', 'OTHER'],
  'admin.blocklist_enforcement': ['BLOCK', 'FLAG'],
  'platform.outbox_publication_status': ['PENDING', 'PUBLISHED', 'FAILED'],
};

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

  it('should create every enum type with exactly the ERD values, in order', async () => {
    const rows = await db.migrations.query<Array<{ type_name: string; labels: string[] }>>(
      `SELECT n.nspname || '.' || t.typname AS type_name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
         FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_enum e ON e.enumtypid = t.oid
        GROUP BY 1`,
    );
    const actual = Object.fromEntries(rows.map((r) => [r.type_name, r.labels]));

    expect(actual).toEqual(ERD_ENUMS);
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

  it('should make the relay, failed and retention indexes partial, on the columns their queries use (0005)', async () => {
    const defs = await db.migrations.query<Array<{ indexname: string; indexdef: string }>>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'platform' AND tablename = 'outbox_event'",
    );
    const byName = Object.fromEntries(defs.map((d) => [d.indexname, d.indexdef]));

    expect(byName['ix_outbox_event_pending']).toMatch(/\(created_at, id\) WHERE .*PENDING/);
    expect(byName['ix_outbox_event_failed']).toMatch(/\(updated_at\) WHERE .*FAILED/);
    expect(byName['ix_outbox_event_published_at']).toMatch(/\(published_at\) WHERE .*PUBLISHED/);
    expect(byName['ix_outbox_event_open_key']).toMatch(/\(key, created_at, id\) WHERE .*PUBLISHED/);
  });

  it('should vacuum the outbox table on a fixed dead-row count, lightly throttled, with 2% fresh statistics (0005)', async () => {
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
