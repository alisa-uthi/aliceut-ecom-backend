const preset = require('../jest.preset');
const { testSelection } = require('../jest.selection');

module.exports = {
  ...preset,
  displayName: 'tools',
  rootDir: '.',
  ...testSelection(),
  // Tool specs import by relative path, but tools/outbox/redrive.ts reaches `platform`, whose own
  // files use the `@lib/*` aliases the runtime resolves through tsconfig-paths.
  moduleNameMapper: {
    '^@lib/integrations/(.*)$': '<rootDir>/../libs/integrations/$1',
    '^@lib/platform/consumer$': '<rootDir>/../libs/platform/consumer',
    '^@lib/platform/redis$': '<rootDir>/../libs/platform/redis',
    '^@lib/platform/relay$': '<rootDir>/../libs/platform/relay',
    '^@lib/platform/scheduler$': '<rootDir>/../libs/platform/scheduler',
    '^@lib/platform/testing$': '<rootDir>/../libs/platform/testing',
    '^@lib/(.*)$': '<rootDir>/../libs/$1',
  },
  // The preset's transforms, with this project's tsconfig path. The ESM-only @nestjs/axios that
  // `@lib/shared` pulls in must still be compiled to CommonJS, so the preset's rule is kept.
  transform: {
    ...preset.transform,
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/../tsconfig.json', diagnostics: true }],
  },
};
