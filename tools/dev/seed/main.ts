/**
 * `npm run seed:dev` - DEV ONLY idempotent seed of 100 curated products, 7 accounts (4 demo
 * accounts of US-P-06 plus 3 more sellers), their offers, prices and stock, plus the outbox rows
 * that make the local relay and search consumers index them.
 *
 *   npm run seed:dev [-- --no-events]
 *
 * NEVER a test fixture: no spec outside tools/dev/seed may import this folder, and it refuses to run
 * with NODE_ENV=production. Tests build their own data (testing-guidelines 9).
 *
 * Exception to the app rule "no cross-schema access": this tool writes identity, seller, catalog,
 * pricing, inventory and platform tables directly, because those domains have no running apps yet
 * and the seed must create rows across all of them in one transaction. It reads DATABASE_URL from
 * the environment like migrations/phase-1/datasource.ts. Nothing is published to Kafka here: the
 * outbox relay does that.
 */
import 'reflect-metadata';
import { DataSource } from 'typeorm';

import { loadAccounts, loadFixture, validateFixture } from './fixture';
import { assertDevEnvironment, SeedRefusedError } from './guard';
import { runSeed, type SeedCounts } from './loader';

export function parseSeedArgs(argv: readonly string[]): { withEvents: boolean } {
  let withEvents = true;
  for (const arg of argv) {
    if (arg === '--no-events') withEvents = false;
    else if (arg === '--with-events') withEvents = true;
    else throw new SeedRefusedError(`Unknown argument "${arg}". Usage: npm run seed:dev [-- --no-events]`);
  }
  return { withEvents };
}

export function formatCounts(counts: SeedCounts): string {
  return `Inserted: ${Object.entries(counts).map(([name, value]) => `${name}=${value}`).join(' ')}`;
}

async function main(argv: readonly string[]): Promise<string> {
  const target = assertDevEnvironment(process.env);
  const { withEvents } = parseSeedArgs(argv);
  const accounts = loadAccounts();
  const fixture = validateFixture(loadFixture(), accounts);
  const dataSource = await new DataSource({ type: 'postgres', url: process.env['DATABASE_URL'] as string, synchronize: false, entities: [] }).initialize();
  try {
    return formatCounts(await runSeed(dataSource, fixture, accounts, { withEvents, target, env: process.env, log: (line) => process.stdout.write(`${line}\n`) }));
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (message) => process.stdout.write(`${message}\n`),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = error instanceof SeedRefusedError ? 2 : 1;
    },
  );
}
