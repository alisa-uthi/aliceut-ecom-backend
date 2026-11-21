import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { buildPhase1DataSource } from './datasource-factory';

/**
 * TypeORM CLI entry for the phase-1 sequence (`npm run migration:run|revert|show`). This is
 * tooling, not application code, so it reads DATABASE_URL straight from the environment; when it
 * is unset, apps/api/.env (development-flow Step 2) is loaded.
 */
const ENV_FILE = join(__dirname, '..', '..', 'apps', 'api', '.env');

if (!process.env['DATABASE_URL'] && existsSync(ENV_FILE)) {
  process.loadEnvFile(ENV_FILE);
}

const databaseUrl = process.env['DATABASE_URL'];
if (!databaseUrl) {
  throw new Error('DATABASE_URL is not set. Export it or create apps/api/.env from apps/api/.env.example.');
}

// Each class name ends in a 13-digit form of its sequence, so file order is execution order (ADR-0014).
export default buildPhase1DataSource(databaseUrl, [join(__dirname, '0*.ts')]);
