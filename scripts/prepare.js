#!/usr/bin/env node
/**
 * `npm run prepare`: installs the husky git hooks.
 *
 * Hooks only make sense in a git checkout on a developer machine. Skipping is correct, and silent,
 * where there is no .git (a Docker build context excludes it) or the install runs in CI or with
 * husky pruned (`npm ci --omit=dev`). Everywhere else a husky failure is REAL and must fail the
 * install, not be swallowed: the old `husky || true` hid a broken hook setup on dev machines.
 */
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

const root = join(__dirname, '..');

function skipReason() {
  if (process.env.CI) {
    return 'CI environment';
  }
  if (process.env.HUSKY === '0') {
    return 'HUSKY=0';
  }
  if (!existsSync(join(root, '.git'))) {
    return 'no .git directory';
  }
  if (!existsSync(join(root, 'node_modules', 'husky'))) {
    return 'husky is not installed (production install)';
  }
  return undefined;
}

const reason = skipReason();
if (reason) {
  process.stdout.write(`prepare: skipping git hooks (${reason}).\n`);
  process.exit(0);
}

const result = spawnSync(process.execPath, [join(root, 'node_modules', 'husky', 'bin.js')], { cwd: root, stdio: 'inherit' });
process.exit(result.status === null ? 1 : result.status);
