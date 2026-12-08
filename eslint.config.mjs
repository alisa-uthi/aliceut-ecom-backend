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

const APPS_PATTERN = { group: ['@app/*', '@workers/*', '@pricing/*', '**/apps/**'], message: 'libs must not import from apps.' };
const DOMAIN_MODULES_PATTERN = {
  // '@lib/platform*' covers the barrel and the '@lib/platform/relay' entry: shared must not depend on platform.
  group: ['@lib/catalog*', '@lib/orders*', '@lib/inventory*', '@lib/cart*', '@lib/identity*', '@lib/seller*', '@lib/admin*', '@lib/search*', '@lib/notifications*', '@lib/platform*'],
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
const FRAMEWORK_PATTERN = {
  group: ['@nestjs/*', 'typeorm', 'class-validator', 'class-transformer'],
  message: 'domain/ must have zero framework imports.',
};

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
            { pattern: '@workers/**', group: 'internal' },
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
    rules: { 'no-restricted-imports': ['error', { patterns: [APPS_PATTERN, DEEP_IMPORT_PATTERN, RELATIVE_ESCAPE_PATTERN] }] },
  },
  {
    files: ['libs/shared/**/*.ts', 'libs/contracts/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [APPS_PATTERN, DEEP_IMPORT_PATTERN, RELATIVE_ESCAPE_PATTERN, DOMAIN_MODULES_PATTERN] },
      ],
    },
  },
  {
    files: ['libs/*/src/domain/**/*.ts', 'apps/*/src/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [APPS_PATTERN, DEEP_IMPORT_PATTERN, RELATIVE_ESCAPE_PATTERN, FRAMEWORK_PATTERN] },
      ],
    },
  },
  {
    // Apps compose libs through their barrels too.
    files: ['apps/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [DEEP_IMPORT_PATTERN] }] },
  },
);
