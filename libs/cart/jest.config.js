const preset = require('../../jest.preset');

module.exports = {
  ...preset,
  displayName: 'cart',
  rootDir: '.',
  collectCoverageFrom: ['src/**/*.ts', '!src/**/*.spec.ts', '!src/**/*.interface.ts'],
  coverageDirectory: '../../coverage/libs/cart',
  coverageThreshold: { global: { branches: 80, statements: 85, lines: 85, functions: 85 } },
};
