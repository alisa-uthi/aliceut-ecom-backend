/**
 * Which spec files a Jest run covers (testing-guidelines 11): unit specs run on every PR, and
 * `*.integration.spec.ts` specs, which start a real Postgres through testcontainers and so need
 * Docker, run on merge to main.
 *
 * `JEST_INTEGRATION=1` (set by the `test:integration` targets) selects ONLY the integration specs;
 * without it they are ignored. `e2e` also picks up `*.e2e-spec.ts`: the app projects boot a Nest
 * app with every external dependency stubbed, so those need no container and stay in the PR suite.
 */
const integrationOnly = process.env.JEST_INTEGRATION === '1';

function testSelection(e2e = false) {
  const unit = e2e ? '.*\\.(e2e-)?spec\\.ts$' : '.*\\.spec\\.ts$';
  return integrationOnly
    ? { testRegex: '.*\\.integration\\.spec\\.ts$', testPathIgnorePatterns: ['/node_modules/'] }
    : { testRegex: unit, testPathIgnorePatterns: ['/node_modules/', '\\.integration\\.spec\\.ts$'] };
}

module.exports = { testSelection, integrationOnly };
