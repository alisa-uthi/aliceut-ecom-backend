const preset = require('../../jest.preset');

module.exports = {
  ...preset,
  displayName: 'notifications',
  rootDir: '.',
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.spec.ts', '!src/**/*.interface.ts'],
  coverageDirectory: '../../coverage/libs/notifications',
  coverageThreshold: { global: { branches: 60, statements: 65, lines: 65, functions: 65 } },
};
