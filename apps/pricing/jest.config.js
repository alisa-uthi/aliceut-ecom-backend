const preset = require('../../jest.preset');

module.exports = {
  ...preset,
  displayName: 'pricing',
  rootDir: '.',
  collectCoverageFrom: ['src/**/*.ts', '!src/**/main.ts', '!src/**/*.spec.ts', '!src/**/*.interface.ts', '!src/**/*.module.ts', '!src/**/index.ts'],
  coverageDirectory: '../../coverage/apps/pricing',
  coverageThreshold: { global: { branches: 80, statements: 85, lines: 85, functions: 85 } },
};
