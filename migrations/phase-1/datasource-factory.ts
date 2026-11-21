import { DataSource, type MixedList } from 'typeorm';

/** The phase-1 state table (database-migrations.md 2): its own, so phase-2 cannot interfere. */
export const PHASE_1_MIGRATIONS_TABLE = 'schema_migrations_phase1';

/**
 * Builds the phase-1 migrations DataSource. `synchronize` is false in every environment and no
 * entity is loaded: a migration is raw SQL, TypeORM only sequences and records it. `each` gives
 * every migration its own transaction, so its SQL and its history row commit together.
 *
 * `migrations` is a glob (the CLI) or a list of migration classes (tests, which cannot rely on
 * TypeORM's dynamic import inside the Jest VM).
 */
export function buildPhase1DataSource(databaseUrl: string, migrations: MixedList<string | (new () => object)>): DataSource {
  return new DataSource({
    type: 'postgres',
    url: databaseUrl,
    synchronize: false,
    migrationsTableName: PHASE_1_MIGRATIONS_TABLE,
    migrationsTransactionMode: 'each',
    migrations,
    entities: [],
  });
}
