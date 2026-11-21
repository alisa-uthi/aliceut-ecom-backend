/**
 * Integration-test database support: a throwaway Postgres (testcontainers, random host port) with
 * the REAL phase-1 raw-SQL migrations applied, never synchronize (testing-guidelines 4.2). Test
 * support only: it is not exported from any production barrel.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { DataSource } from 'typeorm';

import { buildPhase1DataSource } from '../migrations/phase-1/datasource-factory';

const MIGRATIONS_DIR = join(__dirname, '..', 'migrations', 'phase-1');
export const POSTGRES_IMAGE = 'postgres:18-alpine';

export interface TestDatabase {
  readonly url: string;
  /** Migrations DataSource, initialised. */
  readonly migrations: DataSource;
  stop(): Promise<void>;
}

/** Every `0*.ts` migration class, in filename (= execution) order. */
export function loadPhase1MigrationClasses(): Array<new () => object> {
  return readdirSync(MIGRATIONS_DIR)
    .filter((file) => /^0\d{3}_.+\.ts$/.test(file))
    .sort()
    .map((file) => {
      // Discovery by filename keeps a new migration covered with no edit here; a static import cannot.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(join(MIGRATIONS_DIR, file)) as Record<string, new () => object>;
      const cls = Object.values(mod)[0];
      if (!cls) {
        throw new Error(`${file} exports no migration class.`);
      }
      return cls;
    });
}

export function buildTestMigrationsDataSource(url: string): DataSource {
  return buildPhase1DataSource(url, loadPhase1MigrationClasses());
}

/** Starts a fresh Postgres and applies every migration. `migrate: false` leaves it empty. */
export async function startTestDatabase(options: { migrate?: boolean } = {}): Promise<TestDatabase> {
  const container: StartedPostgreSqlContainer = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
  const url = container.getConnectionUri();
  const migrations = buildTestMigrationsDataSource(url);
  await migrations.initialize();
  if (options.migrate ?? true) {
    await migrations.runMigrations();
  }
  return {
    url,
    migrations,
    stop: async (): Promise<void> => {
      if (migrations.isInitialized) {
        await migrations.destroy();
      }
      await container.stop();
    },
  };
}
