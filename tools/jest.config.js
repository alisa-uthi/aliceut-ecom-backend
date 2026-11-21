const preset = require('../jest.preset');
const { testSelection } = require('../jest.selection');

module.exports = {
  ...preset,
  displayName: 'tools',
  rootDir: '.',
  ...testSelection(),
  moduleNameMapper: {},
  transform: { '^.+\.ts$': ['ts-jest', { tsconfig: '<rootDir>/../tsconfig.json', diagnostics: true }] },
};
