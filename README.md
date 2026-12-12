# aliceut-ecom-backend

NestJS monorepo, one app per domain (Nx, npm, Node 22). Specs live in the sibling `aliceut-ecom-document` repo and are canonical; rules for contributors and agents are in [`CLAUDE.md`](CLAUDE.md).

## Contents

- [Quick start](#quick-start)
- [npm scripts](#npm-scripts)
- [Repo layout](#repo-layout)
- [Running locally](#running-locally)
- [Docker images](#docker-images)
- [Secret scanning](#secret-scanning-pre-commit)

## Quick start

```bash
npm ci               # install deps (also installs husky hooks via `prepare`)
npm run typecheck    # tsc --noEmit
npm run lint
npm test
npm run build
```

Requires Node >= 22 (`.nvmrc`).

## npm scripts

### Build and quality

| Command | What it does |
|---------|--------------|
| `npm run build` | Build every project (`nx run-many -t build`). |
| `npm run lint` | Lint every project, including the import-boundary rules. |
| `npm run typecheck` | Type-check the whole repo with `tsc --noEmit`. Build bundles are not type-checked, so CI runs this. |
| `npm test` | Unit tests for every project. Coverage floors are enforced per project. |
| `npm run test:integration` | Integration tests (testcontainers, needs Docker). Runs serially, no Nx cache. |
| `npm run prepare` | Installs the husky git hooks. Runs automatically after `npm ci`; skips quietly in CI and Docker builds. |

### Run services on the host

| Command | What it does |
|---------|--------------|
| `npm run dev:api` | Start the HTTP API (`apps/api`). |
| `npm run dev:search-consumer [-- <topic>]` | Start one search Kafka consumer. Default topic is `product-changed`; an unknown name prints the valid ones. |
| `npm run dev:outbox-relay` | Start the outbox relay. Needed for outbox rows to reach Kafka. |

### Database migrations

Raw-SQL migrations in `migrations/phase-1/`, applied through the TypeORM CLI. One migration per invocation.

| Command | What it does |
|---------|--------------|
| `npm run migration:run` | Apply the next pending migration. |
| `npm run migration:revert` | Revert the last applied migration. |
| `npm run migration:show` | List migrations and whether each is applied. |
| `npm run mongo:bootstrap` | Create the MongoDB audit/activity collections, indexes and TTLs. Idempotent. |

### Kafka, Avro and OpenAPI

| Command | What it does |
|---------|--------------|
| `npm run schemas:register` | Register every `libs/contracts/avro/*.avsc` in the Schema Registry (BACKWARD compatibility). Idempotent. |
| `npm run avro:types` | Regenerate TypeScript payload types from the `.avsc` files. |
| `npm run avro:types:check` | Fail if the generated types are out of date. |
| `npm run openapi:generate` | Rewrite `libs/contracts/openapi/aliceut-v1.json` from the API. CI runs it and fails on a git diff. |
| `npm run openapi:check` | Fail if the committed OpenAPI file differs from the API, without rewriting it. |

### Operator tools

| Command | What it does |
|---------|--------------|
| `npm run outbox:redrive -- [--topic <t>] [--id <id>] [--dry-run]` | Move `FAILED` outbox rows back to `PENDING` with a fresh attempt budget. |
| `npm run outbox:explain-claim` | Print `EXPLAIN ANALYZE` of the relay claim query on a skewed throwaway DB. Needs Docker. Manual measuring tool, not run in CI. |
| `npm run search:seed-events -- --scenario <name>` | Insert fixture events into the outbox to exercise search consumers by hand. |
| `npm run search:seed-events -- --replay` | Reset already-published seeded rows to `PENDING` so they publish again. |

## Repo layout

```
apps/api            the one HTTP image; mounts every domain's http/ module
apps/<domain>       http/, schedulers/, consumers/ per domain (pricing, search, catalog, identity, cart so far)
apps/outbox-relay   the single outbox relay image, for every domain
libs/shared         errors, money, logging, pagination, guards
libs/platform       outbox, idempotency, health, metrics
libs/contracts      Avro schemas, generated event types, cross-domain interfaces
migrations/         raw-SQL migrations
tools/              CI, Avro, Mongo, OpenAPI, outbox and dev scripts
docker/             compose support (Kafka, Postgres, Grafana, ...)
bruno/              API request collection
```

Placement rules, import boundaries and domain conventions: "Where code goes" in [`CLAUDE.md`](CLAUDE.md).

## Running locally

### Docker Compose

```bash
docker compose up -d                    # stack without the 12 search consumers
docker compose --profile search up -d   # stack plus the search consumers
```

Every variable has a dev default, so the stack boots with no `.env`. To override, copy `docker/.env.compose.example` to `.env` (git-ignored).

### Host mode

Run the infrastructure with Compose, then start each process yourself:

1. `npm run dev:api`
2. `npm run dev:outbox-relay`
3. `npm run dev:search-consumer -- <topic>` (one process per consumer group; same as `npx nx run search:serve --consumer=<topic>`)

The relay is not part of the API or any consumer. Without it (or the `outbox-relay` compose service) no outbox row reaches Kafka.

## Docker images

Every `main.ts` entry point is its own image, built from the one `Dockerfile` with an esbuild bundle from `tools/ci/build-entry.mjs`:

```bash
docker build --target entry --build-arg ENTRY_IMAGE=<image> .
```

To add an entry, create `apps/<domain>/src/schedulers/<job>/main.ts` or `apps/<domain>/src/consumers/main.ts` (one per domain; `CONSUMER_GROUP` picks the group). The outbox relay is the single app `apps/outbox-relay`, not per domain.

```bash
node tools/ci/list-entries.mjs    # show every discovered entry
```

CI builds each discovered image.

## Secret scanning (pre-commit)

[gitleaks](https://github.com/gitleaks/gitleaks) scans every commit for secrets, locally through [pre-commit](https://pre-commit.com) and again in CI (`secret-scan`). Install the hook once per clone:

```bash
pip install pre-commit    # needs Python 3.11+
pre-commit install
```

- The hook is defined in `.pre-commit-config.yaml`, with gitleaks pinned to the version CI uses. `pre-commit` builds gitleaks itself, so the first commit after install is slower.
- There is no allowlist and no gitleaks config file. If a test or example value is flagged, change the value so it no longer looks like a secret; do not add an exemption.
- A secret that reached a commit is compromised: rotate it, and rewrite the branch before opening the PR. CI scans every commit in the PR, so deleting it in a later commit is not enough.
- `SKIP=gitleaks git commit ...` skips the hook for one commit. CI still scans, so a skipped secret fails the PR.
- When `GITLEAKS_VERSION` in `.github/workflows/ci.yml` changes, bump `rev` in `.pre-commit-config.yaml` to match.

More detail: `guidelines/development-flow.md` (Secret scanning) in `aliceut-ecom-document`.
