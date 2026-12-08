const preset = require('../../jest.preset');
const { testSelection } = require('../../jest.selection');

module.exports = {
  ...preset,
  displayName: 'search',
  rootDir: '.',
  ...testSelection(true),
  collectCoverageFrom: ['src/**/*.ts', '!src/**/main.ts', '!src/**/*.spec.ts'],
  coverageDirectory: '../../coverage/apps/search',
  coverageThreshold: { global: { branches: 70, statements: 75, lines: 75, functions: 75 } },
};
