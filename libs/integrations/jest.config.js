const preset = require('../../jest.preset');

module.exports = {
  ...preset,
  displayName: 'integrations',
  rootDir: '.',
  collectCoverageFrom: ['**/*.ts', '!**/*.spec.ts', '!**/*.interface.ts', '!**/index.ts'],
  coverageDirectory: '../../coverage/libs/integrations',
  coverageThreshold: { global: { branches: 70, statements: 75, lines: 75, functions: 75 } },
};
