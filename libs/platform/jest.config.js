const preset = require('../../jest.preset');

module.exports = {
  ...preset,
  displayName: 'platform',
  rootDir: '.',
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.spec.ts', '!src/**/*.testing.ts', '!src/**/*.interface.ts'],
  coverageDirectory: '../../coverage/libs/platform',
  coverageThreshold: { global: { branches: 70, statements: 75, lines: 75, functions: 75 } },
};
