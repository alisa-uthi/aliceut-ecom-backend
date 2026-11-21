import type { DataSource } from 'typeorm';

export interface RedriveFilter {
  /** Only rows destined for this topic. */
  topic?: string | undefined;
  /** Only this outbox row (= event) id. */
  id?: string | undefined;
  /** Count what would move and change nothing. */
  dryRun?: boolean | undefined;
}

export interface RedriveResult {
  dryRun: boolean;
  total: number;
  byTopic: Record<string, number>;
}

const COUNT_SQL = `
  SELECT topic, count(*)::int AS n
    FROM platform.outbox_event
   WHERE publication_status = 'FAILED'
     AND ($1::text IS NULL OR topic = $1)
     AND ($2::uuid IS NULL OR id = $2)
   GROUP BY topic`;

// updated_at = clock_timestamp() (the database clock, at the moment of the statement) restarts the retry bookkeeping consistently; attempt_count 0
// gives the row a fresh budget and exempts it from backoff. published_at stays NULL.
const REDRIVE_SQL = `
  WITH moved AS (
    UPDATE platform.outbox_event
       SET publication_status = 'PENDING', attempt_count = 0, updated_at = clock_timestamp()
     WHERE publication_status = 'FAILED'
       AND ($1::text IS NULL OR topic = $1)
       AND ($2::uuid IS NULL OR id = $2)
    RETURNING topic)
  SELECT topic, count(*)::int AS n FROM moved GROUP BY topic`;

/**
 * Moves FAILED outbox rows back to PENDING with a fresh attempt budget (the operator's re-drive
 * path: a FAILED row is otherwise kept for retention and never retried). Lives in `platform`
 * because only platform writes platform.* tables; the CLI in tools/outbox calls it. Rows come back
 * in their original created_at order, ahead of the same-key rows they were blocking.
 */
export async function redriveFailedOutbox(dataSource: DataSource, filter: RedriveFilter = {}): Promise<RedriveResult> {
  const dryRun = filter.dryRun === true;
  const params = [filter.topic ?? null, filter.id ?? null];
  const found = await dataSource.query<Array<{ topic: string; n: number }>>(dryRun ? COUNT_SQL : REDRIVE_SQL, params);
  const byTopic: Record<string, number> = {};
  let total = 0;
  for (const row of found) {
    byTopic[row.topic] = row.n;
    total += row.n;
  }
  return { dryRun, total, byTopic };
}
