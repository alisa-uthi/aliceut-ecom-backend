# CI

Workflow: `.github/workflows/ci.yml`. Spec: `aliceut-ecom-document/guidelines/git-workflow.md` section 7 and `testing-guidelines.md` section 11.

## Jobs

| Job (check name) | Runs on | What it does |
|---|---|---|
| `build-and-test` | PR, push to main | `npm ci`, `npm run typecheck`, `nx run-many -t lint` (money rule), `nx run-many -t test` (coverage floors from each project's jest config), `nx run-many -t build`, OpenAPI drift check (skipped until `libs/contracts/openapi/aliceut-v1.json` and the `openapi:generate` script exist) |
| `commitlint` | PR only | PR title and every PR commit against `commitlint.config.js` (Conventional Commits, scope-enum from git-workflow 7.2) |
| `secret-scan` | PR, push to main | gitleaks (pinned 8.30.1, checksum-verified) with `.gitleaks.toml`; self-test, commit-range scan, working-tree scan. US-P-08 |

The `claude-design-review` job (git-workflow 7.3) is not added: it needs the `ANTHROPIC_API_KEY` secret. A TODO in the workflow marks the place.

Note: `scope-enum` is a warning (level 1) as specified, so an unknown scope or `payment` warns but does not fail. Type and subject rules fail.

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

git-workflow 7.1 lists the checks as `build`, `test`, `lint`, `security`; here they are consolidated into the three jobs above because they share one install and Nx cache.

## Local

- `npm run secret-scan:selftest` (needs `gitleaks` on PATH, or `GITLEAKS=/path/to/gitleaks`)
- `.husky/pre-push` prints the review reminder and never blocks the push. Husky installs through the `prepare` script on `npm install`.
- Allowlisted for secret scanning: the three `.env.example` files and `tools/test-env.ts` (fake test values). Real `.env` files are gitignored.
