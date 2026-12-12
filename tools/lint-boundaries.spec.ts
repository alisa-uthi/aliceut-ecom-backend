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
  pricingImportsSearchHttp: { dir: 'apps/pricing/src/http', specifier: '@search/http' },
  pricingImportsApi: { dir: 'apps/pricing/src/http', specifier: '@app/main' },
  pricingImportsOrders: { dir: 'apps/pricing/src/http', specifier: '@lib/orders' },
  pricingRelativeEscape: { dir: 'apps/pricing/src/http/x/y', specifier: '../../../../search/src/main' },
  pricingDeepLib: { dir: 'apps/pricing/src/http', specifier: '@lib/platform/src/health/describe-error' },
  pricingBarrelOk: { dir: 'apps/pricing/src/http', specifier: '@lib/shared' },
  pricingDomainImportsOrders: { dir: 'apps/pricing/src/domain', specifier: '@lib/orders' },
  searchImportsPricing: { dir: 'apps/search/src/consumers/x', specifier: '@pricing/http' },
  searchImportsApi: { dir: 'apps/search/src/http', specifier: '@app/main' },
  searchImportsOutboxRelay: { dir: 'apps/search/src/consumers/x', specifier: '@outbox-relay/main' },
  searchImportsOrders: { dir: 'apps/search/src/index', specifier: '@lib/orders' },
  searchRelativeEscape: { dir: 'apps/search/src/http/x/y', specifier: '../../../../pricing/src/main' },
  searchDeepLib: { dir: 'apps/search/src/http', specifier: '@lib/platform/src/health/describe-error' },
  searchBarrelOk: { dir: 'apps/search/src/consumers/x', specifier: '@lib/platform/consumer' },
  searchHttpFromApi: { dir: 'apps/api/src', specifier: '@search/http' },
  searchDeepSearch: { dir: 'apps/api/src', specifier: '@search/consumers/offer-changed/offer-changed.consumer' },
  searchImportedByLib: { dir: 'libs/orders/src', specifier: '@search/http' },
  outboxRelayImportsPricing: { dir: 'apps/outbox-relay/src', specifier: '@pricing/http' },
  outboxRelayImportsSearchHttp: { dir: 'apps/outbox-relay/src', specifier: '@search/http' },
  outboxRelayImportsApi: { dir: 'apps/outbox-relay/src', specifier: '@app/main' },
  outboxRelayImportsOrders: { dir: 'apps/outbox-relay/src', specifier: '@lib/orders' },
  outboxRelayRelativeEscape: { dir: 'apps/outbox-relay/src/health/x', specifier: '../../../../search/src/main' },
  outboxRelayBarrelOk: { dir: 'apps/outbox-relay/src', specifier: '@lib/platform/relay' },
  apiImportsOutboxRelay: { dir: 'apps/api/src', specifier: '@outbox-relay/main' },
  pricingImportsOutboxRelay: { dir: 'apps/pricing/src/http', specifier: '@outbox-relay/main' },
  libImportsOutboxRelay: { dir: 'libs/orders/src', specifier: '@outbox-relay/main' },
  integrationsImportsPlatform: { dir: 'libs/integrations/open-er-api', specifier: '@lib/platform' },
  integrationsImportsApp: { dir: 'libs/integrations/open-er-api', specifier: '@search/http' },
  integrationsImportsSibling: { dir: 'libs/integrations/open-er-api', specifier: '../elasticsearch/elasticsearch-client' },
  integrationsImportsSiblingAlias: { dir: 'libs/integrations/open-er-api', specifier: '@lib/integrations/elasticsearch' },
  integrationsDeepOwnSrc: { dir: 'libs/integrations/elasticsearch', specifier: '@lib/integrations/open-er-api/open-er-api.provider' },
  integrationsHttpOk: { dir: 'libs/integrations/open-er-api', specifier: '../_http/outbound-http' },
  integrationsContractsOk: { dir: 'libs/integrations/open-er-api', specifier: '@lib/contracts' },
  appImportsIntegrationsHttp: { dir: 'apps/search/src/http', specifier: '@lib/integrations/_http' },
  appImportsIntegrationsHttpFile: { dir: 'apps/pricing/src/http', specifier: '@lib/integrations/_http/outbound-http' },
  appImportsIntegrationsDeep: { dir: 'apps/search/src/http', specifier: '@lib/integrations/elasticsearch/elasticsearch-client' },
  catalogHttpFromApi: { dir: 'apps/api/src', specifier: '@catalog/http' },
  catalogDeepFromApi: { dir: 'apps/api/src', specifier: '@catalog/persistence/catalog.typeorm-repository' },
  catalogImportsPricing: { dir: 'apps/catalog/src/http', specifier: '@pricing/http' },
  catalogImportsSearch: { dir: 'apps/catalog/src/http', specifier: '@search/http' },
  catalogImportsApi: { dir: 'apps/catalog/src/http', specifier: '@app/main' },
  catalogImportsOrders: { dir: 'apps/catalog/src/http', specifier: '@lib/orders' },
  catalogImportsSeller: { dir: 'apps/catalog/src/http', specifier: '@lib/seller' },
  catalogDomainImportsInventory: { dir: 'apps/catalog/src/domain', specifier: '@lib/inventory' },
  catalogDomainImportsNest: { dir: 'apps/catalog/src/domain/services', specifier: '@nestjs/common' },
  catalogRelativeEscape: { dir: 'apps/catalog/src/http/x/y', specifier: '../../../../pricing/src/main' },
  catalogDeepLib: { dir: 'apps/catalog/src/http', specifier: '@lib/platform/src/health/describe-error' },
  catalogContractsOk: { dir: 'apps/catalog/src/http', specifier: '@lib/contracts' },
  pricingImportsCatalog: { dir: 'apps/pricing/src/http', specifier: '@catalog/http' },
  searchImportsCatalog: { dir: 'apps/search/src/http', specifier: '@catalog/http' },
  outboxRelayImportsCatalog: { dir: 'apps/outbox-relay/src', specifier: '@catalog/http' },
  catalogImportedByLib: { dir: 'libs/orders/src', specifier: '@catalog/http' },
  identityHttpFromApi: { dir: 'apps/api/src', specifier: '@identity/http' },
  identityTestingFromApiSrc: { dir: 'apps/api/src', specifier: '@identity/http/testing' },
  identityTestingFromApiTest: { dir: 'apps/api/test', specifier: '@identity/http/testing' },
  identityDeepFromApiTest: { dir: 'apps/api/test', specifier: '@identity/persistence/identity.typeorm-repository' },
  identityDeepFromApi: { dir: 'apps/api/src', specifier: '@identity/persistence/identity.typeorm-repository' },
  identityImportsCatalog: { dir: 'apps/identity/src/http', specifier: '@catalog/http' },
  identityImportsPricing: { dir: 'apps/identity/src/http', specifier: '@pricing/http' },
  identityImportsApi: { dir: 'apps/identity/src/http', specifier: '@app/main' },
  identityImportsSeller: { dir: 'apps/identity/src/http', specifier: '@lib/seller' },
  identityDomainImportsNest: { dir: 'apps/identity/src/domain', specifier: '@nestjs/common' },
  identityDomainImportsSeller: { dir: 'apps/identity/src/domain', specifier: '@lib/seller' },
  identityRelativeEscape: { dir: 'apps/identity/src/http/x/y', specifier: '../../../../catalog/src/main' },
  identityContractsOk: { dir: 'apps/identity/src/http', specifier: '@lib/contracts' },
  identityPlatformOk: { dir: 'apps/identity/src/http', specifier: '@lib/platform' },
  catalogImportsIdentity: { dir: 'apps/catalog/src/http', specifier: '@identity/http' },
  pricingImportsIdentity: { dir: 'apps/pricing/src/http', specifier: '@identity/http' },
  searchImportsIdentity: { dir: 'apps/search/src/http', specifier: '@identity/http' },
  outboxRelayImportsIdentity: { dir: 'apps/outbox-relay/src', specifier: '@identity/http' },
  identityImportedByLib: { dir: 'libs/orders/src', specifier: '@identity/http' },
  cartHttpFromApi: { dir: 'apps/api/src', specifier: '@cart/http' },
  cartDeepFromApi: { dir: 'apps/api/src', specifier: '@cart/persistence/cart.typeorm-repository' },
  cartImportsCatalog: { dir: 'apps/cart/src/http', specifier: '@catalog/http' },
  cartImportsPricing: { dir: 'apps/cart/src/http', specifier: '@pricing/http' },
  cartImportsIdentity: { dir: 'apps/cart/src/http', specifier: '@identity/http' },
  cartImportsApi: { dir: 'apps/cart/src/http', specifier: '@app/main' },
  cartImportsOrders: { dir: 'apps/cart/src/http', specifier: '@lib/orders' },
  cartDomainImportsNest: { dir: 'apps/cart/src/domain', specifier: '@nestjs/common' },
  cartDomainImportsInventory: { dir: 'apps/cart/src/domain', specifier: '@lib/inventory' },
  cartRelativeEscape: { dir: 'apps/cart/src/http/x/y', specifier: '../../../../catalog/src/main' },
  cartContractsOk: { dir: 'apps/cart/src/http', specifier: '@lib/contracts' },
  cartImportedByCatalog: { dir: 'apps/catalog/src/http', specifier: '@cart/http' },
  cartImportedByIdentity: { dir: 'apps/identity/src/http', specifier: '@cart/http' },
  cartImportedByPricing: { dir: 'apps/pricing/src/http', specifier: '@cart/http' },
  cartImportedBySearch: { dir: 'apps/search/src/http', specifier: '@cart/http' },
  cartImportedByOutboxRelay: { dir: 'apps/outbox-relay/src', specifier: '@cart/http' },
  cartImportedByLib: { dir: 'libs/orders/src', specifier: '@cart/http' },
  minioImportsPlatform: { dir: 'libs/integrations/minio', specifier: '@lib/platform' },
  minioImportsSibling: { dir: 'libs/integrations/minio', specifier: '@lib/integrations/open-er-api' },
  minioContractsOk: { dir: 'libs/integrations/minio', specifier: '@lib/contracts' },
  appImportsMinioDeep: { dir: 'apps/search/src/http', specifier: '@lib/integrations/minio/minio-object-storage' },
  appImportsMinioOk: { dir: 'apps/search/src/http', specifier: '@lib/integrations/minio' },
  appImportsIntegrationsOk: { dir: 'apps/search/src/http', specifier: '@lib/integrations/elasticsearch' },
  libImportsIntegrationsHttp: { dir: 'libs/platform/src', specifier: '@lib/integrations/_http' },
  sharedImportsIntegrations: { dir: 'libs/shared/src', specifier: '@lib/integrations/open-er-api' },
  appImportsDevSeed: { dir: 'apps/search/src/http', specifier: '../../../../tools/dev/seed/ids' },
  libImportsDevSeed: { dir: 'libs/shared/src', specifier: '../../../tools/dev/seed/ids' },
  apiImportsDevSeed: { dir: 'apps/api/src', specifier: '../../../tools/dev/seed/ids' },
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

  it('should ban every @pricing and @search path from apps/api except their http entries', () => {
    expect(reported.pricingDeepPricing.join(' ')).toContain('only @pricing/http, @search/http, @catalog/http, @identity/http and @cart/http');
    expect(reported.pricingHttpFromApi).toEqual([]);
    expect(reported.searchDeepSearch.join(' ')).toContain('only @pricing/http, @search/http, @catalog/http, @identity/http and @cart/http');
    expect(reported.searchHttpFromApi).toEqual([]);
  });

  it('should keep apps/pricing off the other apps', () => {
    expect(reported.pricingImportsSearchHttp.join(' ')).toContain('apps/pricing must not import another app');
    expect(reported.pricingImportsApi.join(' ')).toContain('apps/pricing must not import another app');
  });

  it('should keep apps/pricing off the domain libs, in http and in domain/', () => {
    expect(reported.pricingImportsOrders.join(' ')).toContain('domain lib');
    expect(reported.pricingDomainImportsOrders.join(' ')).toContain('domain lib');
  });

  it('should reject a relative escape and a deep lib import inside apps/pricing, and accept a lib barrel', () => {
    expect(reported.pricingRelativeEscape.join(' ')).toContain('sibling');
    expect(reported.pricingDeepLib.join(' ')).toContain('barrel');
    expect(reported.pricingBarrelOk).toEqual([]);
  });

  it('should keep apps/search off every other app, the domain libs and relative escapes, and accept the platform consumer entry', () => {
    expect(reported.searchImportsPricing.join(' ')).toContain('apps/search must not import another app');
    expect(reported.searchImportsApi.join(' ')).toContain('apps/search must not import another app');
    expect(reported.searchImportsOutboxRelay.join(' ')).toContain('apps/search must not import another app');
    expect(reported.searchImportsOrders.join(' ')).toContain('domain lib');
    expect(reported.searchRelativeEscape.join(' ')).toContain('sibling');
    expect(reported.searchDeepLib.join(' ')).toContain('barrel');
    expect(reported.searchBarrelOk).toEqual([]);
  });

  it('should keep every lib off apps/search', () => {
    expect(reported.searchImportedByLib.join(' ')).toContain('apps');
  });

  it('should keep apps/outbox-relay off every other app, the domain libs and relative escapes', () => {
    expect(reported.outboxRelayImportsPricing.join(' ')).toContain('apps/outbox-relay must not import another app');
    expect(reported.outboxRelayImportsSearchHttp.join(' ')).toContain('apps/outbox-relay must not import another app');
    expect(reported.outboxRelayImportsApi.join(' ')).toContain('apps/outbox-relay must not import another app');
    expect(reported.outboxRelayImportsOrders.join(' ')).toContain('domain lib');
    expect(reported.outboxRelayRelativeEscape.join(' ')).toContain('sibling');
    expect(reported.outboxRelayBarrelOk).toEqual([]);
  });

  it('should keep every other app and every lib off apps/outbox-relay', () => {
    expect(reported.apiImportsOutboxRelay.join(' ')).toContain('only @pricing/http, @search/http, @catalog/http, @identity/http and @cart/http');
    expect(reported.pricingImportsOutboxRelay.join(' ')).toContain('apps/pricing must not import another app');
    expect(reported.searchImportsOutboxRelay.join(' ')).toContain('apps/search must not import another app');
    expect(reported.libImportsOutboxRelay.join(' ')).toContain('apps');
  });

  it('should keep libs/integrations off platform, apps and sibling providers, and allow _http and contracts', () => {
    expect(reported.integrationsImportsPlatform.join(' ')).toContain('only libs/shared and libs/contracts');
    expect(reported.integrationsImportsApp.join(' ')).toContain('apps');
    expect(reported.integrationsImportsSibling.join(' ')).toContain('must not import another provider');
    expect(reported.integrationsImportsSiblingAlias.join(' ')).toContain('relative imports');
    expect(reported.integrationsDeepOwnSrc.join(' ')).toContain('barrel');
    expect(reported.integrationsHttpOk).toEqual([]);
    expect(reported.integrationsContractsOk).toEqual([]);
    expect(reported.minioImportsPlatform.join(' ')).toContain('only libs/shared and libs/contracts');
    expect(reported.minioImportsSibling.join(' ')).toContain('relative imports');
    expect(reported.minioContractsOk).toEqual([]);
  });

  it('should let consumers import only @lib/integrations/<provider>, never _http or a deep path', () => {
    expect(reported.appImportsIntegrationsHttp.join(' ')).toContain('internal to libs/integrations');
    expect(reported.appImportsIntegrationsHttpFile.join(' ')).toContain('internal to libs/integrations');
    expect(reported.libImportsIntegrationsHttp.join(' ')).toContain('internal to libs/integrations');
    expect(reported.appImportsIntegrationsDeep.join(' ')).toContain('barrel');
    expect(reported.appImportsIntegrationsOk).toEqual([]);
    expect(reported.appImportsMinioDeep.join(' ')).toContain('barrel');
    expect(reported.appImportsMinioOk).toEqual([]);
  });

  it('should keep apps/catalog off every other app, the domain libs and relative escapes, and accept libs/contracts', () => {
    expect(reported.catalogImportsPricing.join(' ')).toContain('apps/catalog must not import another app');
    expect(reported.catalogImportsSearch.join(' ')).toContain('apps/catalog must not import another app');
    expect(reported.catalogImportsApi.join(' ')).toContain('apps/catalog must not import another app');
    expect(reported.catalogImportsOrders.join(' ')).toContain('domain lib');
    expect(reported.catalogImportsSeller.join(' ')).toContain('domain lib');
    expect(reported.catalogDomainImportsInventory.join(' ')).toContain('domain lib');
    expect(reported.catalogDomainImportsNest.join(' ')).toContain('zero framework imports');
    expect(reported.catalogRelativeEscape.join(' ')).toContain('sibling');
    expect(reported.catalogDeepLib.join(' ')).toContain('barrel');
    expect(reported.catalogContractsOk).toEqual([]);
  });

  it('should let apps/api import only @catalog/http, and keep every other app and lib off apps/catalog', () => {
    expect(reported.catalogHttpFromApi).toEqual([]);
    expect(reported.catalogDeepFromApi.join(' ')).toContain('only @pricing/http, @search/http, @catalog/http, @identity/http and @cart/http');
    expect(reported.pricingImportsCatalog.join(' ')).toContain('apps/pricing must not import another app');
    expect(reported.searchImportsCatalog.join(' ')).toContain('apps/search must not import another app');
    expect(reported.outboxRelayImportsCatalog.join(' ')).toContain('apps/outbox-relay must not import another app');
    expect(reported.catalogImportedByLib.join(' ')).toContain('apps');
  });

  it('should let apps/api import only @cart/http, and keep apps/cart off every other app, domain lib and relative escape', () => {
    expect(reported.cartHttpFromApi).toEqual([]);
    expect(reported.cartDeepFromApi.join(' ')).toContain('@cart/http');
    expect(reported.cartImportsCatalog.join(' ')).toContain('apps/cart must not import another app');
    expect(reported.cartImportsPricing.join(' ')).toContain('apps/cart must not import another app');
    expect(reported.cartImportsIdentity.join(' ')).toContain('apps/cart must not import another app');
    expect(reported.cartImportsApi.join(' ')).toContain('apps/cart must not import another app');
    expect(reported.cartImportsOrders.join(' ')).toContain('domain lib');
    expect(reported.cartDomainImportsNest.join(' ')).toContain('zero framework imports');
    expect(reported.cartDomainImportsInventory.join(' ')).toContain('domain lib');
    expect(reported.cartRelativeEscape.join(' ')).toContain('sibling');
    expect(reported.cartContractsOk).toEqual([]);
    expect(reported.cartImportedByCatalog.join(' ')).toContain('apps/catalog must not import another app');
    expect(reported.cartImportedByIdentity.join(' ')).toContain('apps/identity must not import another app');
    expect(reported.cartImportedByPricing.join(' ')).toContain('apps/pricing must not import another app');
    expect(reported.cartImportedBySearch.join(' ')).toContain('apps/search must not import another app');
    expect(reported.cartImportedByOutboxRelay.join(' ')).toContain('apps/outbox-relay must not import another app');
    expect(reported.cartImportedByLib.join(' ')).toContain('apps');
  });

  it('should let apps/api import only @identity/http, and keep apps/identity off every other app, domain lib and relative escape', () => {
    expect(reported.identityHttpFromApi).toEqual([]);
    expect(reported.identityDeepFromApi.join(' ')).toContain('@identity/http');
    // The identity test seam: forbidden in production code, allowed in apps/api/test, and the rest of identity stays closed there.
    expect(reported.identityTestingFromApiSrc.join(' ')).toContain('@identity/http');
    expect(reported.identityTestingFromApiTest).toEqual([]);
    expect(reported.identityDeepFromApiTest.join(' ')).toContain('@identity/http');
    expect(reported.identityImportsCatalog.join(' ')).toContain('apps/identity must not import another app');
    expect(reported.identityImportsPricing.join(' ')).toContain('apps/identity must not import another app');
    expect(reported.identityImportsApi.join(' ')).toContain('apps/identity must not import another app');
    expect(reported.identityImportsSeller.join(' ')).toContain('domain lib');
    expect(reported.identityDomainImportsNest.join(' ')).toContain('zero framework imports');
    expect(reported.identityDomainImportsSeller.join(' ')).toContain('domain lib');
    expect(reported.identityRelativeEscape.join(' ')).toContain('sibling');
    expect(reported.identityContractsOk).toEqual([]);
    expect(reported.identityPlatformOk).toEqual([]);
    expect(reported.catalogImportsIdentity.join(' ')).toContain('apps/catalog must not import another app');
    expect(reported.pricingImportsIdentity.join(' ')).toContain('apps/pricing must not import another app');
    expect(reported.searchImportsIdentity.join(' ')).toContain('apps/search must not import another app');
    expect(reported.outboxRelayImportsIdentity.join(' ')).toContain('apps/outbox-relay must not import another app');
    expect(reported.identityImportedByLib.join(' ')).toContain('apps');
  });

  it('should keep libs/shared off libs/integrations', () => {
    expect(reported.sharedImportsIntegrations.join(' ')).toContain('domain module');
  });

  it('should keep tools/dev/seed out of apps and libs', () => {
    expect(reported.appImportsDevSeed.join(' ')).toContain('dev-only tooling');
    expect(reported.libImportsDevSeed.join(' ')).toContain('dev-only tooling');
    expect(reported.apiImportsDevSeed.join(' ')).toContain('dev-only tooling');
  });
});
