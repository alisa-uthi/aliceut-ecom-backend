#!/usr/bin/env node
// Runs ONE search consumer on the host: `npm run dev:search-consumer [-- <topic>]` or
// `npx nx run search:serve --consumer=<topic>`. The name is the folder under apps/search/src/consumers or the group id
// (`offer-changed` or `search.offer-changed`; default: product-changed). It runs the single entry consumers/main.ts with
// CONSUMER_GROUP set. An unknown name fails with the list instead of a stack trace from the registry.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const consumersDir = join(root, 'apps', 'search', 'src', 'consumers');

export function consumerFolders(dir = consumersDir) {
  return readdirSync(dir)
    .filter((name) => statSync(join(dir, name)).isDirectory() && existsSync(join(dir, name, `${name}.consumer.ts`)))
    .sort();
}

/** `--consumer=<name>`, `--consumer <name>`, or the first bare argument; the default when none is given. */
export function pickConsumer(argv, folders, fallback = 'product-changed') {
  const eq = argv.find((a) => a.startsWith('--consumer='));
  const i = argv.indexOf('--consumer');
  const bare = argv.find((a) => !a.startsWith('-'));
  const given = eq ? eq.slice('--consumer='.length) : i >= 0 ? argv[i + 1] : (bare ?? fallback);
  const name = given?.replace(/^search\./, '');
  if (name === undefined || !folders.includes(name)) {
    throw new Error(`unknown search consumer "${name}". Choose one of: ${folders.join(', ')}`);
  }
  return name;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  let name;
  try {
    name = pickConsumer(process.argv.slice(2), consumerFolders());
  } catch (error) {
    console.error(`serve-search-consumer: ${error.message}`);
    process.exit(2);
  }
  const result = spawnSync(
    process.execPath,
    [
      join(root, 'node_modules', 'ts-node', 'dist', 'bin.js'),
      '-r',
      'tsconfig-paths/register',
      '-P',
      'apps/search/tsconfig.app.json',
      join('apps', 'search', 'src', 'consumers', 'main.ts'),
    ],
    { cwd: root, stdio: 'inherit', env: { ...process.env, CONSUMER_GROUP: `search.${name}`, SERVICE_NAME: process.env.SERVICE_NAME ?? `aliceut-search-${name}` } },
  );
  process.exit(result.status ?? 1);
}
