import js from '@eslint/js';
import importPlugin from 'eslint-plugin-import';
import tseslint from 'typescript-eslint';

/**
 * Money lint rule (backend-coding-standards 2.3): a `number` type on a field whose name contains
 * price, amount, tax, fee or rate. The money rule is required to cover class properties,
 * interface/type-literal members, and also parameters and variables, which the spec selectors
 * do not reach (see the report: a deliberate widening, not a divergence in intent).
 */
const MONEY_NAME = '/price|amount|tax|fee|rate/i';
const MONEY_MESSAGE =
  "Monetary fields (price/amount/tax/fee/rate) must use 'string' or 'Decimal', not 'number'. See conventions/backend-coding-standards.md section 3.";

const moneyRules = [
  { selector: `PropertyDefinition[key.name=${MONEY_NAME}] > TSTypeAnnotation > TSNumberKeyword`, message: MONEY_MESSAGE },
  { selector: `TSPropertySignature[key.name=${MONEY_NAME}] > TSTypeAnnotation > TSNumberKeyword`, message: MONEY_MESSAGE },
  // `price?: number | undefined` and `price: number | null`
  { selector: `PropertyDefinition[key.name=${MONEY_NAME}] TSUnionType > TSNumberKeyword`, message: MONEY_MESSAGE },
  { selector: `TSPropertySignature[key.name=${MONEY_NAME}] TSUnionType > TSNumberKeyword`, message: MONEY_MESSAGE },
  // function parameters and constructor parameter properties: `(unitPrice: number)`
  { selector: `Identifier[name=${MONEY_NAME}] > TSTypeAnnotation > TSNumberKeyword`, message: MONEY_MESSAGE },
  { selector: `Identifier[name=${MONEY_NAME}] > TSTypeAnnotation TSUnionType > TSNumberKeyword`, message: MONEY_MESSAGE },
];

const APPS_PATTERN = { group: ['@app/*', '@search/*', '@pricing/*', '@catalog/*', '@identity/*', '@cart/*', '@outbox-relay/*', '**/apps/**'], message: 'libs must not import from apps.' };
const DOMAIN_MODULES_PATTERN = {
  // '@lib/platform*' covers the barrel and the '@lib/platform/relay' entry: shared must not depend on platform.
  group: ['@lib/catalog*', '@lib/orders*', '@lib/inventory*', '@lib/cart*', '@lib/identity*', '@lib/seller*', '@lib/admin*', '@lib/notifications*', '@lib/platform*', '@lib/integrations*'],
  message: 'shared and contracts must never import a domain module.',
};
// Cross-module access goes through a lib's index.ts only (module-architecture 7 and 9.2): no
// `@lib/catalog/src/...` deep import, and no relative path that climbs out of a lib or app into a
// sibling's `src`. Imports inside one lib stay relative and are not matched.
const DEEP_IMPORT_PATTERN = {
  group: ['@lib/*/src/**', '@lib/*/*/**'],
  message: 'Import another lib through its index.ts barrel (@lib/<name>), never into its src/.',
};
const RELATIVE_ESCAPE_PATTERN = {
  group: ['../../*/src/**', '../../../*/src/**', '../../../../*/src/**', '../../*/index', '../../../*/index'],
  message: 'Do not reach into a sibling lib or app by relative path; use the @lib/<name> barrel.',
};
// libs/integrations: one folder per external system, imported as `@lib/integrations/<provider>` (its index.ts) only.
// `_http` is the lib's own helper, and providers never reach into each other.
const INTEGRATIONS_INTERNAL_PATTERN = {
  group: ['@lib/integrations/_http', '@lib/integrations/_http/**'],
  message: '@lib/integrations/_http is internal to libs/integrations; import a provider (@lib/integrations/<provider>) instead.',
};
const INTEGRATIONS_NO_PLATFORM_PATTERN = {
  group: ['@lib/platform*', '@lib/catalog*', '@lib/orders*', '@lib/inventory*', '@lib/cart*', '@lib/identity*', '@lib/seller*', '@lib/admin*', '@lib/notifications*'],
  message: 'libs/integrations may import only libs/shared and libs/contracts.',
};
const INTEGRATIONS_NO_ALIAS_PATTERN = {
  group: ['@lib/integrations/**'],
  message: 'Inside libs/integrations use relative imports; a provider may reach another folder only through ../_http.',
};
const INTEGRATIONS_NO_SIBLING_PATTERN = {
  group: ['../*', '../*/**', '!../_http', '!../_http/**'],
  message: 'A provider must not import another provider; only ../_http is shared inside libs/integrations.',
};

// tools/dev/seed is dev-only tooling (demo accounts, direct cross-schema writes): never reachable from shipped code.
const DEV_SEED_PATTERN = {
  group: ['**/tools/dev/**', '@tools/dev/**'],
  message: 'tools/dev/seed is dev-only tooling and must never be imported from apps or libs.',
};

const FRAMEWORK_PATTERN = {
  group: ['@nestjs/*', 'typeorm', 'class-validator', 'class-transformer'],
  message: 'domain/ must have zero framework imports.',
};

const DOMAIN_LIB_BARRELS_PATTERN = {
  group: ['@lib/catalog*', '@lib/orders*', '@lib/inventory*', '@lib/cart*', '@lib/identity*', '@lib/seller*', '@lib/admin*', '@lib/notifications*'],
  message: 'A domain app must not import another domain lib. Talk through libs/contracts, Kafka events or HTTP.',
};
const OTHER_APPS_FROM_PRICING = { group: ['@app/**', '@search/**', '@catalog/**', '@identity/**', '@cart/**', '@outbox-relay/**'], message: 'apps/pricing must not import another app.' };
const OTHER_APPS_FROM_SEARCH = { group: ['@app/**', '@pricing/**', '@catalog/**', '@identity/**', '@cart/**', '@outbox-relay/**'], message: 'apps/search must not import another app.' };
const OTHER_APPS_FROM_CATALOG = { group: ['@app/**', '@pricing/**', '@search/**', '@identity/**', '@cart/**', '@outbox-relay/**'], message: 'apps/catalog must not import another app.' };
const OTHER_APPS_FROM_IDENTITY = { group: ['@app/**', '@pricing/**', '@search/**', '@catalog/**', '@cart/**', '@outbox-relay/**'], message: 'apps/identity must not import another app.' };
const OTHER_APPS_FROM_CART = { group: ['@app/**', '@pricing/**', '@search/**', '@catalog/**', '@identity/**', '@outbox-relay/**'], message: 'apps/cart must not import another app.' };
const OTHER_APPS_FROM_OUTBOX_RELAY = { group: ['@app/**', '@pricing/**', '@search/**', '@catalog/**', '@identity/**', '@cart/**'], message: 'apps/outbox-relay must not import another app.' };
// apps/api is the composition root: it may import one thing from each domain app, its http entry.
const OTHER_APPS_FROM_API = {
  group: ['@outbox-relay/**', '@pricing/**', '!@pricing/http', '@search/**', '!@search/http', '@catalog/**', '!@catalog/http', '@identity/**', '!@identity/http', '@cart/**', '!@cart/http'],
  message: 'apps/api may import only @pricing/http, @search/http, @catalog/http, @identity/http and @cart/http from another app, never @outbox-relay/* or a deeper @pricing/*, @search/*, @catalog/*, @identity/* or @cart/* path.',
};
const PER_APP = [
  { files: ['apps/pricing/**/*.ts'], extra: [OTHER_APPS_FROM_PRICING, DOMAIN_LIB_BARRELS_PATTERN] },
  { files: ['apps/search/**/*.ts'], extra: [OTHER_APPS_FROM_SEARCH, DOMAIN_LIB_BARRELS_PATTERN] },
  { files: ['apps/catalog/**/*.ts'], extra: [OTHER_APPS_FROM_CATALOG, DOMAIN_LIB_BARRELS_PATTERN] },
  { files: ['apps/identity/**/*.ts'], extra: [OTHER_APPS_FROM_IDENTITY, DOMAIN_LIB_BARRELS_PATTERN] },
  { files: ['apps/cart/**/*.ts'], extra: [OTHER_APPS_FROM_CART, DOMAIN_LIB_BARRELS_PATTERN] },
  { files: ['apps/outbox-relay/**/*.ts'], extra: [OTHER_APPS_FROM_OUTBOX_RELAY, DOMAIN_LIB_BARRELS_PATTERN] },
  { files: ['apps/api/src/**/*.ts'], extra: [OTHER_APPS_FROM_API] },
  // apps/api/test (integration specs) may additionally use the identity test seam; production code in apps/api/src may not.
  { files: ['apps/api/test/**/*.ts'], extra: [{ ...OTHER_APPS_FROM_API, group: [...OTHER_APPS_FROM_API.group, '!@identity/http/testing'] }] },
];

export default tseslint.config(
  { ignores: ['dist/**', 'coverage/**', 'node_modules/**', '.nx/**', '**/*.js', '**/*.mjs'] },

  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,

  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: { import: importPlugin },
    settings: {
      'import/resolver': { typescript: { project: './tsconfig.json' }, node: true },
      'import/parsers': { '@typescript-eslint/parser': ['.ts'] },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/explicit-function-return-type': ['error', { allowExpressions: true, allowTypedFunctionExpressions: true }],
      'no-console': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      'no-restricted-syntax': ['error', ...moneyRules],
      'import/order': [
        'error',
        {
          groups: ['builtin', 'external', 'internal', ['parent', 'sibling', 'index']],
          pathGroups: [
            { pattern: '@app/**', group: 'internal' },
            { pattern: '@lib/**', group: 'internal' },
            { pattern: '@search/**', group: 'internal' },
            { pattern: '@identity/**', group: 'internal' },
            { pattern: '@cart/**', group: 'internal' },
            { pattern: '@outbox-relay/**', group: 'internal' },
          ],
          pathGroupsExcludedImportTypes: ['builtin'],
          'newlines-between': 'always',
          alphabetize: { order: 'asc', caseInsensitive: true },
        },
      ],
      // NestJS injects classes by metadata, so type-only import rewriting would break DI.
      '@typescript-eslint/consistent-type-imports': 'off',
      '@typescript-eslint/no-extraneous-class': 'off',
    },
  },

  // Tests: mocks and supertest bodies are untyped by nature.
  {
    files: ['**/*.spec.ts', '**/*.e2e-spec.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },

  // Import boundaries (module-architecture 3 and 7). Flat config does not merge a rule across
  // blocks (the last match wins), so every block restates the patterns that apply to its files.
  {
    files: ['libs/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [APPS_PATTERN, DEEP_IMPORT_PATTERN, INTEGRATIONS_INTERNAL_PATTERN, RELATIVE_ESCAPE_PATTERN, DEV_SEED_PATTERN] }] },
  },
  {
    files: ['libs/integrations/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [APPS_PATTERN, DEEP_IMPORT_PATTERN, INTEGRATIONS_NO_ALIAS_PATTERN, INTEGRATIONS_NO_PLATFORM_PATTERN, INTEGRATIONS_NO_SIBLING_PATTERN, DEV_SEED_PATTERN] },
      ],
    },
  },
  {
    files: ['libs/shared/**/*.ts', 'libs/contracts/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [APPS_PATTERN, DEEP_IMPORT_PATTERN, INTEGRATIONS_INTERNAL_PATTERN, RELATIVE_ESCAPE_PATTERN, DOMAIN_MODULES_PATTERN, DEV_SEED_PATTERN] },
      ],
    },
  },
  // Apps: no deep imports, no relative escape, and no import of another app or domain lib (per app below).
  // Flat config lets the last matching block win, so these come before the domain/ block, which restates them.
  ...PER_APP.map(({ files, extra }) => ({
    files,
    rules: { 'no-restricted-imports': ['error', { patterns: [DEEP_IMPORT_PATTERN, INTEGRATIONS_INTERNAL_PATTERN, RELATIVE_ESCAPE_PATTERN, DEV_SEED_PATTERN, ...extra] }] },
  })),
  {
    files: ['libs/*/src/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [APPS_PATTERN, DEEP_IMPORT_PATTERN, INTEGRATIONS_INTERNAL_PATTERN, RELATIVE_ESCAPE_PATTERN, FRAMEWORK_PATTERN] },
      ],
    },
  },
  {
    files: ['apps/*/src/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [APPS_PATTERN, DEEP_IMPORT_PATTERN, INTEGRATIONS_INTERNAL_PATTERN, RELATIVE_ESCAPE_PATTERN, FRAMEWORK_PATTERN, DOMAIN_LIB_BARRELS_PATTERN] },
      ],
    },
  },
);
