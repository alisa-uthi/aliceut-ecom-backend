/**
 * `npm run outbox:explain-claim` - seeds a throwaway Postgres (testcontainers) with a deliberately
 * skewed outbox and prints EXPLAIN (ANALYZE, BUFFERS) of the relay's claim query. Needs Docker. Not
 * run in CI: it is a measuring tool, so a change to the claim SQL or its indexes can be judged with
 * numbers instead of by eye.
 *
 * The data is the worst case the claim has to survive, with the BLOCKED rows the OLDEST so that a
 * plan walking ix_outbox_event_pending from the head meets all of them first:
 *   - 1 key with a FAILED head and 20,000 PENDING events queued behind it
 *   - 1,000 further keys, each with a FAILED head and 10 PENDING followers (10,000 blocked rows)
 *   - 100,000 PENDING rows over 10,000 keys, of which the 30,000 above are part
 *   - 200,000 PUBLISHED rows (history the partial indexes must not pay for)
 * Override the batch with `--batch N` (default 100) and print the plan with `--plan`.
 */
import { readFileSync } from 'node:fs';

import { DataSource } from 'typeorm';

import { OUTBOX_CLAIM_SQL } from '../../libs/platform';
import { startTestDatabase } from '../test-db';

const batchFlag = process.argv.indexOf('--batch');
const BATCH = batchFlag === -1 ? 100 : Number(process.argv[batchFlag + 1]);
const BACKOFF = [500, 60_000];
const sqlFlag = process.argv.indexOf('--sql');
/** `--sql <file>` measures an alternative claim query on the same data (a candidate fix) instead of the shipped one. */
const CLAIM_SQL = sqlFlag === -1 ? OUTBOX_CLAIM_SQL : readFileSync(process.argv[sqlFlag + 1] ?? '', 'utf8');
/** `--ddl <file>` is run once after seeding (a candidate index or column). */
const ddlFlag = process.argv.indexOf('--ddl');

/** One INSERT per population, all columns the table requires, timestamps ascending per population. */
const SEED = [
  // PUBLISHED history, the oldest rows of all.
  `INSERT INTO platform.outbox_event (aggregate_type, aggregate_id, topic, key, event_type, event_version, payload, correlation_id, occurred_at, publication_status, attempt_count, published_at, created_at, updated_at)
   SELECT 'a', gen_random_uuid(), 'product.changed', 'pub-' || g, 'e', 1, '{}', gen_random_uuid(), now(), 'PUBLISHED', 1, now(),
          now() - interval '3 days' + g * interval '1 millisecond', now()
     FROM generate_series(1, 200000) g`,
  // The big blocked key: FAILED head, then 20,000 queued events.
  `INSERT INTO platform.outbox_event (aggregate_type, aggregate_id, topic, key, event_type, event_version, payload, correlation_id, occurred_at, publication_status, attempt_count, created_at, updated_at)
   SELECT 'a', gen_random_uuid(), 'product.changed', 'big-blocked', 'e', 1, '{}', gen_random_uuid(), now(),
          CASE WHEN g = 1 THEN 'FAILED' ELSE 'PENDING' END::platform.outbox_publication_status, CASE WHEN g = 1 THEN 10 ELSE 0 END,
          now() - interval '2 days' + g * interval '1 millisecond', now()
     FROM generate_series(1, 20001) g`,
  // 1,000 keys with a FAILED head and 10 followers each.
  `INSERT INTO platform.outbox_event (aggregate_type, aggregate_id, topic, key, event_type, event_version, payload, correlation_id, occurred_at, publication_status, attempt_count, created_at, updated_at)
   SELECT 'a', gen_random_uuid(), 'product.changed', 'blocked-' || (g / 11), 'e', 1, '{}', gen_random_uuid(), now(),
          CASE WHEN g % 11 = 0 THEN 'FAILED' ELSE 'PENDING' END::platform.outbox_publication_status, CASE WHEN g % 11 = 0 THEN 10 ELSE 0 END,
          now() - interval '1 day' + g * interval '1 millisecond', now()
     FROM generate_series(0, 11999) g
    WHERE g % 11 = 0 OR (g % 11) BETWEEN 1 AND 10`,
  // The remaining PENDING rows (70,000) spread over 9,000 ready keys.
  `INSERT INTO platform.outbox_event (aggregate_type, aggregate_id, topic, key, event_type, event_version, payload, correlation_id, occurred_at, publication_status, attempt_count, created_at, updated_at)
   SELECT 'a', gen_random_uuid(), 'product.changed', 'ready-' || (g % 9000), 'e', 1, '{}', gen_random_uuid(), now(), 'PENDING', 0,
          now() - interval '1 hour' + g * interval '1 millisecond', now()
     FROM generate_series(1, 70000) g`,
];

async function main(): Promise<void> {
  const db = await startTestDatabase();
  const ds = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
  try {
    for (const sql of SEED) {
      await ds.query(sql);
    }
    if (ddlFlag !== -1) {
      await ds.query(readFileSync(process.argv[ddlFlag + 1] ?? '', 'utf8'));
    }
    await ds.query('ANALYZE platform.outbox_event');
    const counts = await ds.query<Array<{ publication_status: string; n: string }>>(
      'SELECT publication_status, count(*) AS n FROM platform.outbox_event GROUP BY 1 ORDER BY 1',
    );
    process.stdout.write(`seeded: ${counts.map((c) => `${c.publication_status}=${c.n}`).join(' ')}\n`);

    const params = [BATCH, ...BACKOFF];
    // Warm the cache once, then measure three times: the first run pays for cold buffers.
    await ds.query(CLAIM_SQL.replace('FOR UPDATE OF e SKIP LOCKED', ''), params);
    for (let run = 1; run <= 3; run += 1) {
      const runner = ds.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      try {
        const plan = (await runner.query(`EXPLAIN (ANALYZE, BUFFERS) ${CLAIM_SQL}`, params)) as Array<Record<string, string>>;
        const lines = plan.map((p) => p['QUERY PLAN'] ?? '');
        const exec = lines.find((l) => l.startsWith('Execution Time')) ?? '';
        const planning = lines.find((l) => l.startsWith('Planning Time')) ?? '';
        process.stdout.write(`run ${run}: ${planning} | ${exec}\n`);
        if (run === 3 || process.argv.includes('--plan')) {
          process.stdout.write(`${lines.join('\n')}\n`);
        }
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    }
  } finally {
    await ds.destroy();
    await db.stop();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
