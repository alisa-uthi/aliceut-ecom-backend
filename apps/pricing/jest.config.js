const preset = require('../../jest.preset');

module.exports = {
  ...preset,
  displayName: 'pricing',
  rootDir: '.',
  // Only pure wiring is excluded: the entry file and the barrel. Modules with logic are specced.
  collectCoverageFrom: ['src/**/*.ts', '!src/**/main.ts', '!src/**/index.ts', '!src/**/*.spec.ts', '!src/**/*.interface.ts'],
  coverageDirectory: '../../coverage/apps/pricing',
  coverageThreshold: { global: { branches: 80, statements: 85, lines: 85, functions: 85 } },
};
