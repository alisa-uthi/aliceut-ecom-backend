import { DataSource } from 'typeorm';

import { startTestDatabase, type TestDatabase } from '../test-db';
import { formatRedriveResult, parseRedriveArgs, RedriveUsageError, runRedrive } from './redrive';

jest.setTimeout(180_000);

const ID = '019268ab-0000-7000-8000-000000000001';

describe('parseRedriveArgs', () => {
  it('should REFUSE a bare invocation: re-driving every FAILED row releases every blocked aggregate at once', () => {
    expect(() => parseRedriveArgs([])).toThrow(RedriveUsageError);
    expect(() => parseRedriveArgs([])).toThrow(/without --all/);
  });

  it('should accept --all as the explicit "everything, for real"', () => {
    expect(parseRedriveArgs(['--all'])).toEqual({});
  });

  it('should accept a dry run with no filter and no --all: it changes nothing', () => {
    expect(parseRedriveArgs(['--dry-run'])).toEqual({ dryRun: true });
  });

  it('should accept --all with --dry-run', () => {
    expect(parseRedriveArgs(['--all', '--dry-run'])).toEqual({ dryRun: true });
  });

  it.each([[['--all', '--topic', 'a.b']], [['--all', '--id', ID]]])('should refuse --all combined with a filter: %j', (argv) => {
    expect(() => parseRedriveArgs(argv)).toThrow(/--all cannot be combined/);
  });

  it('should parse topic, id and dry-run', () => {
    expect(parseRedriveArgs(['--topic', 'offer.changed', '--id', ID, '--dry-run'])).toEqual({
      topic: 'offer.changed',
      id: ID,
      dryRun: true,
    });
  });

  it.each([[['--topic']], [['--topic', '--dry-run']], [['--id', 'not-a-uuid']], [['--bogus']], [['offer.changed']]])(
    'should reject %j as a usage error',
    (argv) => {
      expect(() => parseRedriveArgs(argv)).toThrow(RedriveUsageError);
    },
  );
});

describe('formatRedriveResult', () => {
  it('should say nothing changed on a dry run and list topics sorted', () => {
    const text = formatRedriveResult({ dryRun: true, total: 3, byTopic: { 'b.topic': 1, 'a.topic': 2 } });

    expect(text).toBe('3 FAILED outbox row(s) would be re-driven (dry run, nothing changed).\n  a.topic: 2\n  b.topic: 1');
  });

  it('should report a real run', () => {
    expect(formatRedriveResult({ dryRun: false, total: 0, byTopic: {} })).toBe('0 FAILED outbox row(s) re-driven to PENDING.');
  });
});

describe('runRedrive (real Postgres)', () => {
  let db: TestDatabase;
  let admin: DataSource;

  beforeAll(async () => {
    db = await startTestDatabase();
    admin = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
  });

  afterAll(async () => {
    await admin.destroy();
    await db.stop();
  });

  beforeEach(async () => {
    await admin.query('TRUNCATE platform.outbox_event');
    await admin.query(
      `INSERT INTO platform.outbox_event (id, aggregate_type, aggregate_id, topic, key, event_type, event_version, payload, correlation_id, occurred_at, publication_status, attempt_count, created_at, updated_at)
       VALUES ($1::uuid, 'catalog.product', $1::uuid, 'product.changed', $1::text, 'product.changed', 1, '{}', $1::uuid, now(), 'FAILED', 10, now(), now())`,
      [ID],
    );
  });

  const status = async (): Promise<string> =>
    (await admin.query<Array<{ publication_status: string }>>('SELECT publication_status FROM platform.outbox_event'))[0]
      ?.publication_status ?? '';

  it('should print the count and leave the row alone on --dry-run', async () => {
    const out = await runRedrive(db.url, ['--dry-run']);

    expect(out).toContain('1 FAILED outbox row(s) would be re-driven');
    expect(await status()).toBe('FAILED');
  });

  it('should refuse a bare real run and leave the row FAILED, and re-drive it once --all is given', async () => {
    await expect(runRedrive(db.url, [])).rejects.toBeInstanceOf(RedriveUsageError);
    expect(await status()).toBe('FAILED');

    const out = await runRedrive(db.url, ['--all']);

    expect(out).toContain('1 FAILED outbox row(s) re-driven to PENDING');
    expect(await status()).toBe('PENDING');
  });

  it('should re-drive for real and print per-topic counts', async () => {
    const out = await runRedrive(db.url, ['--topic', 'product.changed', '--id', ID]);

    expect(out).toBe('1 FAILED outbox row(s) re-driven to PENDING.\n  product.changed: 1');
    expect(await status()).toBe('PENDING');
  });

  it('should refuse bad arguments before touching the database', async () => {
    await expect(runRedrive(db.url, ['--id', 'nope'])).rejects.toBeInstanceOf(RedriveUsageError);
    expect(await status()).toBe('FAILED');
  });
});
