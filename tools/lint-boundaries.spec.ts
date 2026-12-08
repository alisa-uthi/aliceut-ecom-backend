import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * Proves the module-boundary lint rules fire. The flat config is ESM, which Jest's CommonJS VM
 * cannot load, so the cases are written as throwaway fixtures inside the tree (the TypeScript
 * project service only lints files on disk), linted through the real ESLint CLI in a child process
 * and deleted again.
 *
 * Every fixture is linted in ONE ESLint run. Starting the typed-lint project service costs several
 * seconds, so one process per case made this the slowest suite in the repo (about 60 s for 6 tests).
 * Each case gets its own file name, so a result maps back to exactly one case and rules cannot
 * leak between them: ESLint evaluates every file against its own config independently.
 */
const ROOT = join(__dirname, '..');
const ESLINT = join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');

interface Message {
  ruleId: string | null;
  message: string;
}

interface Fixture {
  /** Directory the fixture lives in, relative to the repo root. It decides which rules apply. */
  dir: string;
  specifier: string;
}

const body = (specifier: string): string => `import { Y } from '${specifier}';\nexport const z: unknown = Y;\n`;

/** Named so the tests below read as before; the key is also the fixture's file name. */
const CASES = {
  deepIntoLibFromLib: { dir: 'libs/orders/src', specifier: '@lib/catalog/src/domain/y' },
  deepFromApp: { dir: 'apps/api/src', specifier: '@lib/catalog/src/y' },
  relativeEscape: { dir: 'libs/orders/src/app', specifier: '../../../catalog/src/y' },
  libImportsApp: { dir: 'libs/orders/src', specifier: '@app/main' },
  barrelFromLib: { dir: 'libs/orders/src', specifier: '@lib/shared' },
  inLibRelative: { dir: 'libs/orders/src', specifier: './y' },
  barrelFromApp: { dir: 'apps/api/src', specifier: '@lib/shared' },
  sharedImportsDomain: { dir: 'libs/shared/src', specifier: '@lib/catalog' },
  pricingDeepPricing: { dir: 'apps/api/src', specifier: '@pricing/persistence/pricing.typeorm-repository' },
  pricingHttpFromApi: { dir: 'apps/api/src', specifier: '@pricing/http' },
  pricingImportsWorkers: { dir: 'apps/pricing/src/http', specifier: '@workers/main' },
  pricingImportsApi: { dir: 'apps/pricing/src/http', specifier: '@app/main' },
  pricingImportsSearch: { dir: 'apps/pricing/src/http', specifier: '@lib/search' },
  pricingRelativeEscape: { dir: 'apps/pricing/src/http/x/y', specifier: '../../../../workers/src/main' },
  pricingDeepLib: { dir: 'apps/pricing/src/http', specifier: '@lib/platform/src/health/describe-error' },
  pricingBarrelOk: { dir: 'apps/pricing/src/http', specifier: '@lib/shared' },
  pricingDomainImportsSearch: { dir: 'apps/pricing/src/domain', specifier: '@lib/search' },
  workersImportsPricing: { dir: 'apps/workers/src', specifier: '@pricing/http' },
  workersImportsApi: { dir: 'apps/workers/src', specifier: '@app/main' },
  apiImportsWorkers: { dir: 'apps/api/src', specifier: '@workers/main' },
  outboxRelayImportsPricing: { dir: 'apps/outbox-relay/src', specifier: '@pricing/http' },
  outboxRelayImportsWorkers: { dir: 'apps/outbox-relay/src', specifier: '@workers/main' },
  outboxRelayImportsApi: { dir: 'apps/outbox-relay/src', specifier: '@app/main' },
  outboxRelayImportsSearch: { dir: 'apps/outbox-relay/src', specifier: '@lib/search' },
  outboxRelayRelativeEscape: { dir: 'apps/outbox-relay/src/health/x', specifier: '../../../../workers/src/main' },
  outboxRelayBarrelOk: { dir: 'apps/outbox-relay/src', specifier: '@lib/platform/relay' },
  apiImportsOutboxRelay: { dir: 'apps/api/src', specifier: '@outbox-relay/main' },
  pricingImportsOutboxRelay: { dir: 'apps/pricing/src/http', specifier: '@outbox-relay/main' },
  workersImportsOutboxRelay: { dir: 'apps/workers/src', specifier: '@outbox-relay/main' },
  libImportsOutboxRelay: { dir: 'libs/orders/src', specifier: '@outbox-relay/main' },
} as const satisfies Record<string, Fixture>;

type CaseName = keyof typeof CASES;

const fileOf = (name: CaseName): string => join(ROOT, CASES[name].dir, `zz-boundary-${name}.ts`);

/** The `no-restricted-imports` messages ESLint reported for each case, keyed by case. */
const reported = {} as Record<CaseName, string[]>;

function lintAll(): Record<CaseName, string[]> {
  const names = Object.keys(CASES) as CaseName[];
  // Only remove a directory this run made; never one that already held source.
  const madeDirs = new Set<string>();
  const written: string[] = [];
  try {
    for (const name of names) {
      const target = fileOf(name);
      const dir = dirname(target);
      if (!existsSync(dir) && !madeDirs.has(dir)) {
        madeDirs.add(dir);
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(target, body(CASES[name].specifier));
      written.push(target);
    }
    const run = spawnSync(process.execPath, [ESLINT, ...written, '--format', 'json'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    // ESLint exits 1 when it reports an error, which is the expected outcome here. No JSON on stdout
    // means it did not run (crash, bad config), and that must fail loudly rather than pass as "no messages".
    let results: Array<{ filePath: string; messages: Message[] }>;
    try {
      results = JSON.parse(run.stdout) as Array<{ filePath: string; messages: Message[] }>;
    } catch {
      throw new Error(`ESLint produced no JSON (exit ${String(run.status)}): ${run.stderr}`);
    }
    const byFile = new Map(results.map((r) => [resolve(r.filePath), r.messages]));
    const out = {} as Record<CaseName, string[]>;
    for (const name of names) {
      const messages = byFile.get(resolve(fileOf(name)));
      if (messages === undefined) {
        throw new Error(`ESLint returned no result for the "${name}" fixture`);
      }
      out[name] = messages.filter((m) => m.ruleId === 'no-restricted-imports').map((m) => m.message);
    }
    return out;
  } finally {
    for (const target of written) {
      rmSync(target, { force: true });
    }
    for (const dir of madeDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

describe('module boundary lint', () => {
  beforeAll(() => {
    Object.assign(reported, lintAll());
  }, 120_000);

  it('should reject a deep import into another lib from a lib', () => {
    expect(reported.deepIntoLibFromLib.join(' ')).toContain('barrel');
  });

  it('should reject a deep import from an app', () => {
    expect(reported.deepFromApp.join(' ')).toContain('barrel');
  });

  it('should reject a relative escape into a sibling lib', () => {
    expect(reported.relativeEscape.join(' ')).toContain('sibling');
  });

  it('should reject a lib importing from an app', () => {
    expect(reported.libImportsApp.join(' ')).toContain('apps');
  });

  it('should accept the public barrel and in-lib relative imports', () => {
    expect(reported.barrelFromLib).toEqual([]);
    expect(reported.inLibRelative).toEqual([]);
    expect(reported.barrelFromApp).toEqual([]);
  });

  it('should still keep shared from importing a domain module', () => {
    expect(reported.sharedImportsDomain.join(' ')).toContain('domain module');
  });

  it('should ban every @pricing path from apps/api except @pricing/http', () => {
    expect(reported.pricingDeepPricing.join(' ')).toContain('only @pricing/http');
    expect(reported.pricingHttpFromApi).toEqual([]);
  });

  it('should keep apps/pricing off the other apps', () => {
    expect(reported.pricingImportsWorkers.join(' ')).toContain('apps/pricing must not import another app');
    expect(reported.pricingImportsApi.join(' ')).toContain('apps/pricing must not import another app');
  });

  it('should keep apps/pricing off the domain libs, in http and in domain/', () => {
    expect(reported.pricingImportsSearch.join(' ')).toContain('domain lib');
    expect(reported.pricingDomainImportsSearch.join(' ')).toContain('domain lib');
  });

  it('should reject a relative escape and a deep lib import inside apps/pricing, and accept a lib barrel', () => {
    expect(reported.pricingRelativeEscape.join(' ')).toContain('sibling');
    expect(reported.pricingDeepLib.join(' ')).toContain('barrel');
    expect(reported.pricingBarrelOk).toEqual([]);
  });

  it('should keep apps/workers off pricing and api, and apps/api off workers', () => {
    expect(reported.workersImportsPricing.join(' ')).toContain('apps/workers must not import another app');
    expect(reported.workersImportsApi.join(' ')).toContain('apps/workers must not import another app');
    expect(reported.apiImportsWorkers.join(' ')).toContain('only @pricing/http');
  });

  it('should keep apps/outbox-relay off every other app, the domain libs and relative escapes', () => {
    expect(reported.outboxRelayImportsPricing.join(' ')).toContain('apps/outbox-relay must not import another app');
    expect(reported.outboxRelayImportsWorkers.join(' ')).toContain('apps/outbox-relay must not import another app');
    expect(reported.outboxRelayImportsApi.join(' ')).toContain('apps/outbox-relay must not import another app');
    expect(reported.outboxRelayImportsSearch.join(' ')).toContain('domain lib');
    expect(reported.outboxRelayRelativeEscape.join(' ')).toContain('sibling');
    expect(reported.outboxRelayBarrelOk).toEqual([]);
  });

  it('should keep every other app and every lib off apps/outbox-relay', () => {
    expect(reported.apiImportsOutboxRelay.join(' ')).toContain('only @pricing/http');
    expect(reported.pricingImportsOutboxRelay.join(' ')).toContain('apps/pricing must not import another app');
    expect(reported.workersImportsOutboxRelay.join(' ')).toContain('apps/workers must not import another app');
    expect(reported.libImportsOutboxRelay.join(' ')).toContain('apps');
  });
});
