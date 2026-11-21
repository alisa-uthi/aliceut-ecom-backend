const preset = require('../../jest.preset');

module.exports = {
  ...preset,
  displayName: 'shared',
  rootDir: '.',
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.spec.ts', '!src/**/*.interface.ts'],
  coverageDirectory: '../../coverage/libs/shared',
  coverageThreshold: { global: { branches: 70, statements: 75, lines: 75, functions: 75 } },
};
