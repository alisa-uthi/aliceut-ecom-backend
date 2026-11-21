const preset = require('../../jest.preset');

module.exports = {
  ...preset,
  displayName: 'workers',
  rootDir: '.',
  testRegex: '.*\\.(e2e-)?spec\\.ts$',
  collectCoverageFrom: ['src/**/*.ts', '!src/main.ts', '!src/**/*.spec.ts'],
  coverageDirectory: '../../coverage/apps/workers',
  coverageThreshold: { global: { branches: 70, statements: 75, lines: 75, functions: 75 } },
};
