# aliceut-ecom-backend

NestJS monorepo, one app per domain (Nx, npm, Node 22). Specs live in the sibling `aliceut-ecom-document` repo and are canonical; see `CLAUDE.md`.

```
npm ci
npm run typecheck   # tsc --noEmit
npm run lint        # nx run-many -t lint
npm test            # nx run-many -t test (coverage floors enforced per project)
npm run build
```

## Secret scanning (pre-commit)

[gitleaks](https://github.com/gitleaks/gitleaks) scans every commit for secrets, locally through [pre-commit](https://pre-commit.com) and again in CI (`secret-scan`). Install the hook once per clone:

```
pip install pre-commit    # needs Python 3.11+
pre-commit install
```

- The hook is defined in `.pre-commit-config.yaml`, with gitleaks pinned to the version CI uses. `pre-commit` builds gitleaks itself, so the first commit after install is slower.
- There is no allowlist and no gitleaks config file. If a test or example value is flagged, change the value so it no longer looks like a secret; do not add an exemption.
- A secret that reached a commit is compromised: rotate it, and rewrite the branch before opening the PR. CI scans every commit in the PR, so deleting it in a later commit is not enough.
- `SKIP=gitleaks git commit ...` skips the hook for one commit. CI still scans, so a skipped secret fails the PR.
- When `GITLEAKS_VERSION` in `.github/workflows/ci.yml` changes, bump `rev` in `.pre-commit-config.yaml` to match.

More detail: `guidelines/development-flow.md` (Secret scanning) in `aliceut-ecom-document`.

Layout: `apps/api` (the one HTTP image), `apps/<domain>` (HTTP module, schedulers, consumers per domain; `apps/pricing` and `apps/search` so far, the latter with one image per Kafka consumer group), `apps/outbox-relay` (the single outbox relay image, one relay for every domain, not per domain), `libs/shared`, `libs/platform`, `libs/contracts`. See "Where code goes" in `CLAUDE.md`.
Sprint 0 (common first): workspace, shared primitives, lint rules, global validation and error envelope, event envelope and outbox/idempotency types.

Images: every `main.ts` entry point is its own image, built from the one `Dockerfile` (`--target entry --build-arg ENTRY_IMAGE=<image>`) with an esbuild bundle from `tools/ci/build-entry.mjs`. To add one, create `apps/<domain>/src/schedulers/<job>/main.ts` (or `consumers/<topic>/`; the outbox relay is the single app `apps/outbox-relay`, not per domain); `node tools/ci/list-entries.mjs` shows what is discovered, and CI builds each image.

Compose: `docker compose up -d` starts the stack without the 12 search consumers; add them with `docker compose --profile search up -d`.

Host mode: `npm run dev:api`, `npm run dev:search-consumer [-- <topic>]` (one consumer, default `product-changed`; an unknown name prints the valid ones; one process per group, also `npx nx run search:serve --consumer=<topic>`) and `npm run dev:outbox-relay` are separate processes. The outbox relay is not part of api or a consumer, so run `dev:outbox-relay` (or the `outbox-relay` compose service) or no outbox row reaches Kafka.
