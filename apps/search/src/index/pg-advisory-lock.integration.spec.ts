import { DataSource } from 'typeorm';

import { BootstrapLockTimeoutError, PgAdvisoryLock } from './pg-advisory-lock';
import { ProductsIndexBootstrap, type IndexAdmin } from './products-index.bootstrap';
import { PRODUCTS_INDEX_DEFINITION, type ProductsIndexDefinition } from './products-index.mapping';
import { startTestDatabase, type TestDatabase } from '../../../../tools/test-db';

jest.setTimeout(180_000);

const CONCURRENT_PROCESSES = 12;

/** An in-memory Elasticsearch whose create is slow, so an unlocked race would show: two starts both see "absent". */
class SlowAdmin implements IndexAdmin {
  mappings: Record<string, unknown> | undefined;
  creates = 0;
  running = 0;
  maxRunning = 0;

  async getMappings(): Promise<Record<string, unknown> | undefined> {
    return Promise.resolve(this.mappings);
  }

  async createIndex(_index: string, definition: ProductsIndexDefinition): Promise<void> {
    this.running += 1;
    this.maxRunning = Math.max(this.maxRunning, this.running);
    this.creates += 1;
    await new Promise((resolve) => setTimeout(resolve, 150));
    this.mappings = definition.mappings;
    this.running -= 1;
  }
}

describe('ProductsIndexBootstrap under PgAdvisoryLock against real Postgres', () => {
  let db: TestDatabase;
  const sources: DataSource[] = [];

  beforeAll(async () => {
    db = await startTestDatabase({ migrate: false });
    // One DataSource per simulated process, like the twelve consumer containers.
    for (let i = 0; i < CONCURRENT_PROCESSES; i += 1) {
      sources.push(await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [], poolSize: 2 }).initialize());
    }
  });

  afterAll(async () => {
    await Promise.all(sources.map((source) => source.destroy()));
    await db.stop();
  });

  it('should create the index exactly once and never run two bootstraps at the same time when twelve processes start together', async () => {
    const admin = new SlowAdmin();

    const outcomes = await Promise.all(
      sources.map((source) => new ProductsIndexBootstrap(admin, new PgAdvisoryLock(source), PRODUCTS_INDEX_DEFINITION).run()),
    );

    expect(admin.creates).toBe(1);
    expect(admin.maxRunning).toBe(1);
    expect(outcomes.filter((outcome) => outcome === 'created')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === 'verified')).toHaveLength(CONCURRENT_PROCESSES - 1);
  });

  it('should let a waiter outlast the connection statement_timeout while the holder works, by polling instead of blocking', async () => {
    const [holder] = sources as [DataSource];
    // A 1 s statement_timeout on the waiter's sessions: a blocking pg_advisory_lock would be cancelled after 1 s.
    const waiterSource = await new DataSource({
      type: 'postgres',
      url: db.url,
      synchronize: false,
      entities: [],
      poolSize: 1,
      extra: { options: '-c statement_timeout=1000' },
    }).initialize();
    try {
      let holderStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        holderStarted = resolve;
      });
      const holding = new PgAdvisoryLock(holder).withLock('slow-key', async () => {
        holderStarted();
        await new Promise((resolve) => setTimeout(resolve, 2500));
        return 'holder done';
      });
      await started;

      const waited = await new PgAdvisoryLock(waiterSource, { pollMs: 100 }).withLock('slow-key', () => Promise.resolve('waiter ran'));

      expect(waited).toBe('waiter ran');
      await expect(holding).resolves.toBe('holder done');
    } finally {
      await waiterSource.destroy();
    }
  });

  it('should give up with a timeout error when the holder outlasts the wait budget, and still release its own connection', async () => {
    const [holder, waiter] = sources as [DataSource, DataSource];
    let holderStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      holderStarted = resolve;
    });
    let finish: () => void = () => undefined;
    const holding = new PgAdvisoryLock(holder).withLock('held-key', async () => {
      holderStarted();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    await started;

    await expect(new PgAdvisoryLock(waiter, { waitBudgetMs: 400, pollMs: 50 }).withLock('held-key', () => Promise.resolve('x'))).rejects.toThrow(
      BootstrapLockTimeoutError,
    );

    finish();
    await holding;
    await expect(new PgAdvisoryLock(waiter).withLock('held-key', () => Promise.resolve('after'))).resolves.toBe('after');
  });

  it('should release the lock when the bootstrap fails, so the next process can run', async () => {
    const [first, second] = sources as [DataSource, DataSource];
    const failing = new PgAdvisoryLock(first);

    await expect(failing.withLock('bootstrap-search-index', () => Promise.reject(new Error('mapping drift')))).rejects.toThrow('mapping drift');

    await expect(new PgAdvisoryLock(second).withLock('bootstrap-search-index', () => Promise.resolve('ran'))).resolves.toBe('ran');
  });
});
