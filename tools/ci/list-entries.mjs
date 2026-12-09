#!/usr/bin/env node
// Discovers runtime entry points from the file tree. Every entry is one image.
//   apps/<app>/src/main.ts                          api, outbox-relay, ...
//   apps/<domain>/src/schedulers/<job>/main.ts      image <domain>-<job>
//   apps/<domain>/src/consumers/<topic>/main.ts     image <domain>-<topic>-consumer
//   (the single relay is the app apps/outbox-relay: image outbox-relay, not per domain)
// Usage: node tools/ci/list-entries.mjs [--root=<dir>] [--format=json|matrix] [--ports=<json>] [--consumer-ports=<json>]  (tests: extra port config)
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Names that predate the rule. Compose, Prometheus and dashboards key on them, so they stay stable.
const IMAGE_OVERRIDES = {
  'apps/pricing/src/schedulers/fx-refresh/main.ts': 'pricing-fx-refresh',
};
// LOCAL default listen port per image (see docker-compose.yml). Every process reads it from the one env var PORT.
// Each entry gets its own port so entries can also run side by side on the host with nx serve; deployed environments
// such as Kubernetes set PORT themselves and may share one number, because every pod has its own IP.
// A new entry MUST be added here: discovery throws without it, so an image is never built with a guessed port.
const PORTS = {
  api: { port: 3000 },
  'pricing-fx-refresh': { port: 3002 },
  'outbox-relay': { port: 3003 },
};
// Consumers of one app share ONE port config: each runs in its own container (own network namespace), so the same
// port works for every entry. An app with consumers but no entry here makes discovery throw.
const CONSUMER_PORTS = {
  search: { port: 3010 },
};
const slug = (name) => name.toLowerCase().replace(/[^a-z0-9-]/g, '-');

const dirs = (path) =>
  existsSync(path) ? readdirSync(path).filter((n) => statSync(join(path, n)).isDirectory()).sort() : [];

export function listEntries(root, extraPorts = {}, extraConsumerPorts = {}) {
  const ports = { ...PORTS, ...extraPorts };
  const consumerPorts = { ...CONSUMER_PORTS, ...extraConsumerPorts };
  const entries = [];
  const add = (app, relPath, image, isConsumer = false) => {
    if (!existsSync(join(root, relPath))) return;
    const final = IMAGE_OVERRIDES[relPath] ?? slug(image);
    const parts = relPath.split('/').slice(3, -1);
    const entry = { app, entry: parts.length > 0 ? parts.join('/') : 'main', mainPath: relPath, image: final };
    const portConfig = isConsumer ? consumerPorts[app] : ports[final];
    if (portConfig === undefined) {
      throw new Error(
        isConsumer
          ? `consumer ${relPath} (image "${final}") has no port config: add app "${app}" to CONSUMER_PORTS in tools/ci/list-entries.mjs`
          : `entry ${relPath} (image "${final}") has no port config: add it to PORTS in tools/ci/list-entries.mjs`,
      );
    }
    Object.assign(entry, portConfig);
    entries.push(entry);
  };
  for (const app of dirs(join(root, 'apps'))) {
    const src = `apps/${app}/src`;
    add(app, `${src}/main.ts`, app);
    for (const job of dirs(join(root, src, 'schedulers'))) add(app, `${src}/schedulers/${job}/main.ts`, `${app}-${job}`);
    for (const topic of dirs(join(root, src, 'consumers')))
      add(app, `${src}/consumers/${topic}/main.ts`, `${app}-${topic}-consumer`, true);
  }
  const names = entries.map((e) => e.image);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new Error(`two entries map to image name "${dup}"`);
  return entries;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const arg = (name, dflt) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? dflt;
  const root = resolve(arg('root', join(dirname(fileURLToPath(import.meta.url)), '..', '..')));
  let entries;
  try {
    entries = listEntries(root, JSON.parse(arg('ports', '{}')), JSON.parse(arg('consumer-ports', '{}')));
  } catch (err) {
    console.error(`list-entries: ${err.message}`);
    process.exit(1);
  }
  if (entries.length === 0) {
    console.error('list-entries: no entry points found (an empty matrix would break the CI fromJSON)');
    process.exit(1);
  }
  const format = arg('format', 'json');
  process.stdout.write(`${JSON.stringify(format === 'matrix' ? { include: entries } : entries)}\n`);
}
