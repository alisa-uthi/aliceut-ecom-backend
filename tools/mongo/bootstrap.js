#!/usr/bin/env node
'use strict';
/**
 * Idempotent MongoDB bootstrap (phase-1/technical-design/data-model-mongodb.md): creates the
 * three append-only collections and their indexes, including the TTL index that is the single
 * retention mechanism for each (the TTL ownership section). Safe to run any number of times.
 *
 *   audit_logs       2-year TTL  (63072000 s)
 *   activity_events  90-day TTL  (7776000 s)
 *   pii_access_logs  2-year TTL  (63072000 s)
 *
 * A TTL index whose expireAfterSeconds differs from the spec is corrected with collMod, since
 * createIndex would refuse to re-create it with other options. Nothing else is ever dropped.
 *
 * Environment:
 *   MONGODB_URI  e.g. mongodb://root:...@localhost:27017/aliceut_audit?authSource=admin
 *                (the database in the path is the one bootstrapped; default aliceut_audit)
 *
 * Run: npm run mongo:bootstrap
 */
const TWO_YEARS = 63072000;
const NINETY_DAYS = 7776000;

/** keys use the shape the spec lists; `name` is explicit so the index set is diffable. */
const COLLECTIONS = {
  audit_logs: [
    { name: 'event_id_unique', key: { event_id: 1 }, unique: true },
    { name: 'entity_id_occurred_at', key: { entity_id: 1, occurred_at: -1 } },
    { name: 'event_type_occurred_at', key: { event_type: 1, occurred_at: -1 } },
    { name: 'actor_id_occurred_at', key: { actor_id: 1, occurred_at: -1 } },
    { name: 'correlation_id', key: { correlation_id: 1 } },
    { name: 'occurred_at_ttl', key: { occurred_at: 1 }, expireAfterSeconds: TWO_YEARS },
  ],
  activity_events: [
    { name: 'event_id_unique', key: { event_id: 1 }, unique: true },
    { name: 'entity_id_occurred_at', key: { entity_id: 1, occurred_at: -1 } },
    { name: 'actor_id_occurred_at', key: { actor_id: 1, occurred_at: -1 } },
    { name: 'correlation_id', key: { correlation_id: 1 } },
    { name: 'event_type_occurred_at', key: { event_type: 1, occurred_at: -1 } },
    { name: 'occurred_at_ttl', key: { occurred_at: 1 }, expireAfterSeconds: NINETY_DAYS },
  ],
  pii_access_logs: [
    { name: 'event_id_unique', key: { event_id: 1 }, unique: true },
    { name: 'subject_user_id_occurred_at', key: { subject_user_id: 1, occurred_at: -1 } },
    { name: 'accessor_user_id_occurred_at', key: { accessor_user_id: 1, occurred_at: -1 } },
    { name: 'resource_type_resource_id_occurred_at', key: { resource_type: 1, resource_id: 1, occurred_at: -1 } },
    { name: 'correlation_id', key: { correlation_id: 1 } },
    { name: 'occurred_at_ttl', key: { occurred_at: 1 }, expireAfterSeconds: TWO_YEARS },
  ],
};

/** Key order matters in a Mongo index, so the key is compared as an ordered list of [field, direction]. */
function keyShape(key) {
  return JSON.stringify(Object.entries(key));
}

/**
 * An existing index with the SAME NAME but a different key or uniqueness is not "already there":
 * skipping it would leave the collection silently without the index the spec asks for (a missing
 * unique constraint means duplicate events get through). It is never dropped or rebuilt here,
 * because that is a data decision, so the bootstrap stops and says exactly what differs.
 * `expireAfterSeconds` is the one option corrected in place (collMod), so it is not compared.
 */
function assertSameShape(collection, name, key, options, have) {
  const wantUnique = options.unique === true;
  const haveUnique = have.unique === true;
  // Options that change WHAT an index covers or how it matches. A TTL's expireAfterSeconds is
  // excluded on purpose: it is corrected in place below.
  const wantFilter = JSON.stringify(options.partialFilterExpression ?? null);
  const haveFilter = JSON.stringify(have.partialFilterExpression ?? null);
  const wantSparse = options.sparse === true;
  const haveSparse = have.sparse === true;
  const wantCollation = JSON.stringify(options.collation ?? null);
  const haveCollation = JSON.stringify(have.collation ?? null);
  const differs = [];
  if (keyShape(have.key) !== keyShape(key)) differs.push('key');
  if (haveUnique !== wantUnique) differs.push('unique');
  if (haveFilter !== wantFilter) differs.push('partialFilterExpression');
  if (haveSparse !== wantSparse) differs.push('sparse');
  if (haveCollation !== wantCollation) differs.push('collation');
  // A TTL index and a plain one on the same key are different indexes.
  if ((options.expireAfterSeconds === undefined) !== (have.expireAfterSeconds === undefined)) differs.push('expireAfterSeconds (TTL vs non-TTL)');
  if (differs.length > 0) {
    throw new Error(
      `index ${collection}.${name} already exists with a different definition ` +
        `(differs in: ${differs.join(', ')}; expected key ${JSON.stringify(key)}${wantUnique ? ' unique' : ''}, ` +
        `found key ${JSON.stringify(have.key)}${haveUnique ? ' unique' : ''}). ` +
        'Refusing to skip it: drop or rename the old index deliberately, then re-run.',
    );
  }
}

/**
 * @param {import('mongodb').Db} db
 * @returns {Promise<Array<{collection: string, created: boolean, indexes: string[]}>>}
 */
async function bootstrap(db) {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const report = [];
  for (const [collection, indexes] of Object.entries(COLLECTIONS)) {
    const created = !existing.has(collection);
    if (created) await db.createCollection(collection);
    const coll = db.collection(collection);
    const current = new Map((await coll.indexes()).map((i) => [i.name, i]));
    const touched = [];
    for (const { name, key, ...options } of indexes) {
      const have = current.get(name);
      if (have) assertSameShape(collection, name, key, options, have);
      if (!have) {
        await coll.createIndex(key, { name, ...options });
        touched.push(name);
      } else if (
        options.expireAfterSeconds !== undefined &&
        have.expireAfterSeconds !== options.expireAfterSeconds
      ) {
        await db.command({
          collMod: collection,
          index: { name, expireAfterSeconds: options.expireAfterSeconds },
        });
        touched.push(`${name} (ttl corrected)`);
      }
    }
    report.push({ collection, created, indexes: touched });
  }
  return report;
}

function databaseNameFromUri(uri) {
  const path = new URL(uri).pathname.replace(/^\//, '');
  return path || 'aliceut_audit';
}

async function main() {
  const { MongoClient } = require('mongodb');
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set');
  // A bootstrap against an unreachable MongoDB must fail in seconds, not sit on the driver's 30 s default.
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const dbName = databaseNameFromUri(uri);
    const report = await bootstrap(client.db(dbName));
    for (const r of report) {
      process.stdout.write(
        `mongo-bootstrap: ${dbName}.${r.collection} ${r.created ? 'created' : 'exists'}, ` +
          `${r.indexes.length} index change(s)${r.indexes.length ? `: ${r.indexes.join(', ')}` : ''}\n`,
      );
    }
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`mongo-bootstrap: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

module.exports = { bootstrap, COLLECTIONS, TWO_YEARS, NINETY_DAYS, databaseNameFromUri };
