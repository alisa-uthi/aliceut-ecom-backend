/** Shared Jest preset. Each project sets its own rootDir, displayName and coverage floors. */
module.exports = {
  testEnvironment: 'node',
  moduleFileExtensions: ['ts', 'js', 'json'],
  testRegex: '.*\\.spec\\.ts$',
  transform: {
    // tsconfig.json sets isolatedModules, so ts-jest transpiles per file; tsc --noEmit and the build own type safety.
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/../../tsconfig.json', diagnostics: true }],
  },
  moduleNameMapper: {
    '^@app/(.*)$': '<rootDir>/../../apps/api/src/$1',
    '^@workers/(.*)$': '<rootDir>/../../apps/workers/src/$1',
    '^@lib/(.*)$': '<rootDir>/../../libs/$1',
  },
  setupFiles: [require.resolve('reflect-metadata')],
  passWithNoTests: true,
  coverageReporters: ['text-summary', 'lcov'],
};
