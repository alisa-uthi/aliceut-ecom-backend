const preset = require('../../jest.preset');
const { testSelection } = require('../../jest.selection');

module.exports = {
  ...preset,
  displayName: 'api',
  rootDir: '.',
  ...testSelection(true),
  // The bootstrap specs import the whole AppModule (every domain plus the AWS SDK) in beforeAll. Under CI coverage
  // instrumentation that exceeds Jest's 5 s default, so hooks and tests get a bound that reflects the real cost.
  testTimeout: 30_000,
  collectCoverageFrom: ['src/**/*.ts', '!src/main.ts', '!src/**/*.spec.ts'],
  coverageDirectory: '../../coverage/apps/api',
  coverageThreshold: { global: { branches: 70, statements: 75, lines: 75, functions: 75 } },
};
