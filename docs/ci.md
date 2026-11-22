# CI

Workflow: `.github/workflows/ci.yml`. Spec: `aliceut-ecom-document/guidelines/git-workflow.md` section 7 and `testing-guidelines.md` section 11.

## Jobs

| Job (check name) | Runs on | What it does |
|---|---|---|
| `build-and-test` | PR, push to main | `npm ci`, `npm run typecheck`, `nx run-many -t lint` (money rule), `nx run-many -t test` (unit and no-container specs, coverage floors from each project's jest config), `nx run-many -t build`, OpenAPI drift check. The Nx task cache (`.nx/cache`) is restored and saved keyed on the lockfile |
| `integration` | push to main only | `npm run test:integration`: the `*.integration.spec.ts` specs, which start a real Postgres through testcontainers (Docker is available on `ubuntu-24.04`). **Not a required check** and never runs on a pull request |
| `commitlint` | PR only | PR title and every PR commit against `commitlint.config.js` (Conventional Commits, scope-enum from git-workflow 7.2). Installs only `@commitlint/cli` and `@commitlint/config-conventional`, at the versions pinned in `package.json` |
| `secret-scan` | PR, push to main | gitleaks (pinned 8.30.1, checksum-verified) with its default rules and no allowlist; self-test, commit-range scan, working-tree scan. US-P-08 |

The `claude-design-review` job (git-workflow 7.3) is not added: it needs the `ANTHROPIC_API_KEY` secret. A TODO in the workflow marks the place.

Note: `scope-enum` is a warning (level 1) as specified, so an unknown scope or `payment` warns but does not fail. Type and subject rules fail.

### Unit versus integration specs (testing-guidelines 11)

`jest.selection.js` decides which spec files a Jest run covers, so one tree serves both suites:

- `npm test` / `nx run-many -t test` runs every `*.spec.ts` and the app projects' `*.e2e-spec.ts` **except** `*.integration.spec.ts`. The `*.e2e-spec.ts` files boot a Nest app with every dependency stubbed and need no container, so they stay in the PR suite.
- `npm run test:integration` (`nx run-many -t test:integration`, one project at a time) sets `JEST_INTEGRATION=1`, which selects **only** `*.integration.spec.ts`. The projects that have any are `platform`, `workers` and `tools`.

The coverage floors in each project's jest config are enforced on the unit run. The integration specs add coverage but no floor depends on them: `platform` (the store and the services are exercised by real-database specs) is the project to watch, see the PR description of the change that introduced the split for the figures.

## Branch protection (apply by hand)

GitHub > Settings > Branches > rule for `main`:

- Require a pull request before merging
- Require status checks to pass before merging, required checks:
  - `build-and-test`
  - `commitlint`
  - `secret-scan`
- Require branches to be up to date before merging
- Automatically delete head branches
- Allow squash merging only (Settings > General)

`integration` is deliberately **not** in that list: it runs after the merge, on `main`.

git-workflow 7.1 lists the checks as `build`, `test`, `lint`, `security`; here they are consolidated into the three jobs above because they share one install and Nx cache.

## Workflow hygiene

- Every checkout sets `persist-credentials: false`: no job pushes, so none needs the token left in `.git/config`.
- Event values (`github.event.pull_request.*` SHAs and title) reach `run:` steps only through `env:`, never by inline `${{ }}` interpolation into the script.
- `openapi:generate` and `openapi:check` run `ts-node --transpile-only`: the full typecheck already ran in the `Typecheck` step, so the generator does not pay for it a second time.

## Local

- `npm run secret-scan:selftest` (needs `gitleaks` on PATH, or `GITLEAKS=/path/to/gitleaks`). Besides "a fake secret is detected" it proves that `tools/test-env.ts` is exempted by pattern, not as a file: its known fake values pass, and a different secret planted in the same file is detected.
- `npm run test:integration` needs Docker running.
- `.husky/pre-push` prints the review reminder and never blocks the push. Husky installs through the `prepare` script (`scripts/prepare.js`) on `npm install`; it skips only in CI, with `HUSKY=0`, with no `.git`, or when husky is not installed, and otherwise a husky failure fails the install.
- Allowlisted for secret scanning: the three `.env.example` files as whole files, and the known fake values in `tools/test-env.ts` by regex. Real `.env` files are gitignored.
