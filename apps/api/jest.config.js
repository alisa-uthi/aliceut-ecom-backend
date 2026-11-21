const preset = require('../../jest.preset');

module.exports = {
  ...preset,
  displayName: 'api',
  rootDir: '.',
  testRegex: '.*\\.(e2e-)?spec\\.ts$',
  collectCoverageFrom: ['src/**/*.ts', '!src/main.ts', '!src/**/*.spec.ts'],
  coverageDirectory: '../../coverage/apps/api',
  coverageThreshold: { global: { branches: 70, statements: 75, lines: 75, functions: 75 } },
};
