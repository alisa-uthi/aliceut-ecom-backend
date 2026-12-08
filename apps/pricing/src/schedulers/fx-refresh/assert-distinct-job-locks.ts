import type { DataSource } from 'typeorm';

import type { JobRegistry } from '@lib/platform/scheduler';

/** Boot check: every registered job name is unique and its Postgres `hashtext` differs from every other job's. */
export async function assertDistinctJobLocks(registry: JobRegistry, dataSource: DataSource): Promise<void> {
  await registry.assertDistinctLockKeys(async (name) => {
    const rows = await dataSource.query<Array<{ hash: number }>>('SELECT hashtext($1) AS hash', [name]);
    return Number(rows[0]?.hash);
  });
}
