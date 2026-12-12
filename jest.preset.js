/**
 * Shared Jest preset. Each project sets its own rootDir, displayName and coverage floors. Which spec
 * files run (unit on every PR, integration on merge) is chosen by jest.selection.js.
 */
const { testSelection } = require('./jest.selection');

module.exports = {
  testEnvironment: 'node',
  moduleFileExtensions: ['ts', 'js', 'json'],
  ...testSelection(),
  transform: {
    // tsconfig.json sets isolatedModules, so ts-jest transpiles per file; tsc --noEmit and the build own type safety.
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/../../tsconfig.json', diagnostics: true }],
    // @nestjs/axios 12 and @nestjs/schedule 12 ship ESM only; compile them to CommonJS for Jest. Node 22.12+ loads them
    // natively with require() at runtime, so the build needs no change.
    '[\\\\/]@nestjs[\\\\/](?:axios|schedule)[\\\\/].+\\.js$': [
      'ts-jest',
      { tsconfig: { allowJs: true, module: 'commonjs', target: 'es2022', esModuleInterop: true }, diagnostics: false, isolatedModules: true },
    ],
  },
  transformIgnorePatterns: ['[\\\\/]node_modules[\\\\/](?!@nestjs[\\\\/](?:axios|schedule)[\\\\/])'],
  moduleNameMapper: {
    '^@app/(.*)$': '<rootDir>/../../apps/api/src/$1',
    '^@pricing/(.*)$': '<rootDir>/../../apps/pricing/src/$1',
    '^@catalog/(.*)$': '<rootDir>/../../apps/catalog/src/$1',
    '^@cart/(.*)$': '<rootDir>/../../apps/cart/src/$1',
    '^@identity/(.*)$': '<rootDir>/../../apps/identity/src/$1',
    '^@search/(.*)$': '<rootDir>/../../apps/search/src/$1',
    '^@outbox-relay/(.*)$': '<rootDir>/../../apps/outbox-relay/src/$1',
    '^@lib/integrations/(.*)$': '<rootDir>/../../libs/integrations/$1',
    '^@lib/platform/consumer$': '<rootDir>/../../libs/platform/consumer',
    '^@lib/platform/redis$': '<rootDir>/../../libs/platform/redis',
    '^@lib/platform/relay$': '<rootDir>/../../libs/platform/relay',
    '^@lib/platform/scheduler$': '<rootDir>/../../libs/platform/scheduler',
    '^@lib/platform/testing$': '<rootDir>/../../libs/platform/testing',
    '^@lib/(.*)$': '<rootDir>/../../libs/$1',
  },
  setupFiles: [require.resolve('reflect-metadata')],
  passWithNoTests: true,
  coverageReporters: ['text-summary', 'lcov'],
};
