/**
 * `npm run outbox:redrive` - moves FAILED outbox rows back to PENDING with a fresh attempt budget.
 *
 *   npm run outbox:redrive -- [--topic <topic>] [--id <outbox event id>] [--dry-run]
 *
 * Operator tooling, not application code: it reads DATABASE_URL straight from the environment (like
 * migrations/phase-1/datasource.ts) and delegates the write to `platform`, the sole writer of
 * platform.* tables.
 */
import { DataSource } from 'typeorm';

import { redriveFailedOutbox, type RedriveFilter, type RedriveResult } from '../../libs/platform';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const USAGE = 'Usage: npm run outbox:redrive -- (--all | --topic <topic> | --id <uuid>) [--dry-run]';

export class RedriveUsageError extends Error {}

/** Parses argv (without node and script). Unknown flags and malformed values are usage errors. */
export function parseRedriveArgs(argv: readonly string[]): RedriveFilter {
  const filter: RedriveFilter = {};
  let all = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      filter.dryRun = true;
    } else if (arg === '--all') {
      all = true;
    } else if (arg === '--topic' || arg === '--id') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--') || value.trim() === '') {
        throw new RedriveUsageError(`${arg} needs a value. ${USAGE}`);
      }
      i += 1;
      if (arg === '--id') {
        if (!UUID.test(value)) {
          throw new RedriveUsageError(`--id must be a UUID. ${USAGE}`);
        }
        filter.id = value;
      } else {
        filter.topic = value;
      }
    } else {
      throw new RedriveUsageError(`Unknown argument "${String(arg)}". ${USAGE}`);
    }
  }
  // Re-driving EVERY failed row releases every blocked aggregate at once, so it is never the default:
  // a bare invocation must be a mistake the tool refuses. A dry run is harmless and needs no flag.
  if (filter.topic === undefined && filter.id === undefined && !all && filter.dryRun !== true) {
    throw new RedriveUsageError(`Refusing to re-drive every FAILED row without --all. ${USAGE}`);
  }
  if (all && (filter.topic !== undefined || filter.id !== undefined)) {
    throw new RedriveUsageError(`--all cannot be combined with --topic or --id. ${USAGE}`);
  }
  return filter;
}

export function formatRedriveResult(result: RedriveResult): string {
  const verb = result.dryRun ? 'would be re-driven (dry run, nothing changed)' : 're-driven to PENDING';
  const lines = [`${result.total} FAILED outbox row(s) ${verb}.`];
  for (const [topic, count] of Object.entries(result.byTopic).sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`  ${topic}: ${count}`);
  }
  return lines.join('\n');
}

/** Runs one re-drive against `databaseUrl` and returns the report to print. */
export async function runRedrive(databaseUrl: string, argv: readonly string[]): Promise<string> {
  const filter = parseRedriveArgs(argv);
  const dataSource = await new DataSource({ type: 'postgres', url: databaseUrl, synchronize: false, entities: [] }).initialize();
  try {
    return formatRedriveResult(await redriveFailedOutbox(dataSource, filter));
  } finally {
    await dataSource.destroy();
  }
}

async function main(): Promise<void> {
  const databaseUrl = process.env['DATABASE_URL'];
  if (!databaseUrl) {
    throw new RedriveUsageError('DATABASE_URL is not set. Export it, or run with the apps/outbox-relay/.env values loaded.');
  }
  process.stdout.write(`${await runRedrive(databaseUrl, process.argv.slice(2))}\n`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof RedriveUsageError ? 2 : 1;
  });
}
