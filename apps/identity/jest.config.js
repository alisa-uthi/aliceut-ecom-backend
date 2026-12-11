const preset = require('../../jest.preset');

module.exports = {
  ...preset,
  displayName: 'identity',
  rootDir: '.',
  // Only pure wiring is excluded: the barrel. Modules with logic are specced.
  collectCoverageFrom: ['src/**/*.ts', '!src/**/main.ts', '!src/**/index.ts', '!src/**/*.spec.ts', '!src/**/*.interface.ts'],
  coverageDirectory: '../../coverage/apps/identity',
  coverageThreshold: { global: { branches: 80, statements: 85, lines: 85, functions: 85 } },
};
