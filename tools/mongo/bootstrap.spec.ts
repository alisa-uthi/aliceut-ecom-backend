import { randomUUID } from 'node:crypto';

import { Db, MongoClient } from 'mongodb';

import { bootstrap, COLLECTIONS, databaseNameFromUri, NINETY_DAYS, TWO_YEARS } from './bootstrap';

/**
 * Runs the bootstrap twice against a uniquely named throwaway database on the compose MongoDB
 * (credentials default to docker/.env.compose.example) and drops that database afterwards.
 * Skipped loudly when no MongoDB answers.
 */
const URI =
  process.env['MONGO_TEST_URI'] ?? 'mongodb://root:change_me_mongodb@localhost:27017/?authSource=admin';

describe('mongo bootstrap', () => {
  const dbName = `zz_in14_${randomUUID().replace(/-/g, '')}`;
  let client: MongoClient | undefined;
  let db: Db;

  beforeAll(async () => {
    try {
      const c = new MongoClient(URI, { serverSelectionTimeoutMS: 2000 });
      await c.connect();
      await c.db('admin').command({ ping: 1 });
      client = c;
      db = c.db(dbName);
    } catch {
      process.stderr.write(`SKIPPED: no MongoDB at ${URI.replace(/\/\/.*@/, '//')}\n`);
    }
  });

  afterAll(async () => {
    if (!client) return;
    await db.dropDatabase();
    await client.close();
  });

  const ttlOf = async (collection: string): Promise<number | undefined> =>
    (await db.collection(collection).indexes()).find((i) => i.name === 'occurred_at_ttl')?.expireAfterSeconds;
  const names = async (collection: string): Promise<string[]> =>
    (await db.collection(collection).indexes()).map((i) => i.name as string).sort();

  it('should create the three collections and every indexed key on the first run', async () => {
    if (!client) return;

    const report = await bootstrap(db);

    expect(report.map((r) => [r.collection, r.created])).toEqual([
      ['audit_logs', true],
      ['activity_events', true],
      ['pii_access_logs', true],
    ]);
    for (const [collection, specs] of Object.entries(COLLECTIONS)) {
      expect(await names(collection)).toEqual(['_id_', ...specs.map((s) => s.name)].sort());
    }
  });

  it('should set the 2-year, 90-day and 2-year TTLs and unique event_id indexes', async () => {
    if (!client) return;

    expect(await ttlOf('audit_logs')).toBe(TWO_YEARS);
    expect(await ttlOf('activity_events')).toBe(NINETY_DAYS);
    expect(await ttlOf('pii_access_logs')).toBe(TWO_YEARS);
    expect([TWO_YEARS, NINETY_DAYS]).toEqual([63072000, 7776000]);
    for (const collection of Object.keys(COLLECTIONS)) {
      const idx = (await db.collection(collection).indexes()).find((i) => i.name === 'event_id_unique');
      expect(idx?.unique).toBe(true);
      expect(idx?.key).toEqual({ event_id: 1 });
    }
  });

  it('should change nothing on a second run', async () => {
    if (!client) return;
    const before = await Promise.all(Object.keys(COLLECTIONS).map((c) => db.collection(c).indexes()));

    const report = await bootstrap(db);

    expect(report.every((r) => !r.created && r.indexes.length === 0)).toBe(true);
    const after = await Promise.all(Object.keys(COLLECTIONS).map((c) => db.collection(c).indexes()));
    expect(after).toEqual(before);
  });

  it('should reject a duplicate event_id through the unique index', async () => {
    if (!client) return;
    const doc = { event_id: 'dup', occurred_at: new Date() };
    await db.collection('audit_logs').insertOne({ ...doc });

    await expect(db.collection('audit_logs').insertOne({ ...doc })).rejects.toThrow(/duplicate key/);
  });

  it('should correct a drifted TTL in place and leave the documents', async () => {
    if (!client) return;
    await db.command({ collMod: 'activity_events', index: { name: 'occurred_at_ttl', expireAfterSeconds: 60 } });
    expect(await ttlOf('activity_events')).toBe(60);

    const report = await bootstrap(db);

    expect(await ttlOf('activity_events')).toBe(NINETY_DAYS);
    expect(report.find((r) => r.collection === 'activity_events')?.indexes).toEqual(['occurred_at_ttl (ttl corrected)']);
    expect(await db.collection('audit_logs').countDocuments()).toBe(1);
  });

  describe('an index with the right name but the wrong definition (C10)', () => {
    const driftName = `zz_in14_drift_${randomUUID().replace(/-/g, '')}`;
    let drift: Db;

    beforeAll(() => {
      if (client) drift = client.db(driftName);
    });

    afterAll(async () => {
      if (client) await drift.dropDatabase();
    });

    it('should FAIL, naming the index and what differs, when the key differs, and change nothing', async () => {
      if (!client) return;
      await drift.createCollection('audit_logs');
      await drift.collection('audit_logs').createIndex({ entity_id: 1 }, { name: 'event_id_unique', unique: true });

      await expect(bootstrap(drift)).rejects.toThrow(/audit_logs\.event_id_unique already exists with a different definition/);

      const kept = (await drift.collection('audit_logs').indexes()).find((i) => i.name === 'event_id_unique');
      expect(kept?.key).toEqual({ entity_id: 1 });
    });

    it('should FAIL when the index exists with the right key but is not unique', async () => {
      if (!client) return;
      await drift.collection('audit_logs').dropIndex('event_id_unique');
      await drift.collection('audit_logs').createIndex({ event_id: 1 }, { name: 'event_id_unique' });

      await expect(bootstrap(drift)).rejects.toThrow(/differs in: unique; expected key \{"event_id":1\} unique, found key \{"event_id":1\}\./);
    });

    it('should FAIL when a compound index has the same fields in a different order', async () => {
      if (!client) return;
      await drift.collection('audit_logs').dropIndex('event_id_unique');
      await drift.collection('audit_logs').createIndex({ event_id: 1 }, { name: 'event_id_unique', unique: true });
      await drift.collection('audit_logs').createIndex({ occurred_at: -1, entity_id: 1 }, { name: 'entity_id_occurred_at' });

      await expect(bootstrap(drift)).rejects.toThrow(/audit_logs\.entity_id_occurred_at already exists with a different definition/);
    });

    it('should FAIL naming partialFilterExpression when an index of the right name and key has a partial filter the spec does not', async () => {
      if (!client) return;
      const coll = drift.collection('audit_logs');
      await coll.dropIndex('entity_id_occurred_at').catch(() => undefined);
      await coll.createIndex({ entity_id: 1, occurred_at: -1 }, { name: 'entity_id_occurred_at', partialFilterExpression: { entity_id: { $exists: true } } });

      await expect(bootstrap(drift)).rejects.toThrow(/entity_id_occurred_at already exists with a different definition \(differs in: partialFilterExpression/);
      await coll.dropIndex('entity_id_occurred_at');
    });

    it('should FAIL naming sparse when an index is sparse and the spec says it is not', async () => {
      if (!client) return;
      const coll = drift.collection('audit_logs');
      await coll.createIndex({ entity_id: 1, occurred_at: -1 }, { name: 'entity_id_occurred_at', sparse: true });

      await expect(bootstrap(drift)).rejects.toThrow(/differs in: sparse/);
      await coll.dropIndex('entity_id_occurred_at');
    });

    it('should FAIL naming collation when an index has a collation the spec does not', async () => {
      if (!client) return;
      const coll = drift.collection('audit_logs');
      await coll.createIndex({ entity_id: 1, occurred_at: -1 }, { name: 'entity_id_occurred_at', collation: { locale: 'en', strength: 2 } });

      await expect(bootstrap(drift)).rejects.toThrow(/differs in: collation/);
      await coll.dropIndex('entity_id_occurred_at');
    });

    it('should FAIL when a TTL index has been replaced by a plain index of the same name, and report every difference at once', async () => {
      if (!client) return;
      const coll = drift.collection('audit_logs');
      await coll.dropIndex('occurred_at_ttl');
      await coll.createIndex({ occurred_at: 1 }, { name: 'occurred_at_ttl' });

      await expect(bootstrap(drift)).rejects.toThrow(/occurred_at_ttl already exists with a different definition \(differs in: expireAfterSeconds \(TTL vs non-TTL\)/);
      await coll.dropIndex('occurred_at_ttl');
      await coll.createIndex({ occurred_at: 1 }, { name: 'occurred_at_ttl', expireAfterSeconds: 63072000 });
    });

    it('should still pass, and correct a TTL, when only expireAfterSeconds differs', async () => {
      if (!client) return;
      await drift.collection('audit_logs').dropIndex('entity_id_occurred_at');
      await bootstrap(drift);
      await drift.command({ collMod: 'audit_logs', index: { name: 'occurred_at_ttl', expireAfterSeconds: 60 } });

      await expect(bootstrap(drift)).resolves.toBeDefined();

      const ttl = (await drift.collection('audit_logs').indexes()).find((i) => i.name === 'occurred_at_ttl');
      expect(ttl?.expireAfterSeconds).toBe(TWO_YEARS);
    });
  });

  describe('databaseNameFromUri', () => {
    it('should read the database from the URI path and default to aliceut_audit', () => {
      expect(databaseNameFromUri('mongodb://h:27017/aliceut_audit?authSource=admin')).toBe('aliceut_audit');
      expect(databaseNameFromUri('mongodb://h:27017/?authSource=admin')).toBe('aliceut_audit');
      expect(databaseNameFromUri('mongodb://h:27017/other')).toBe('other');
    });
  });
});
