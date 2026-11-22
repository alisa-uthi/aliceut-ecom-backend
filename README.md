# aliceut-ecom-backend

NestJS modular monolith (Nx, npm, Node 22). Specs live in the sibling `aliceut-ecom-document` repo and are canonical; see `CLAUDE.md`.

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

Layout: `apps/api` (HTTP), `apps/workers` (health only for now), `libs/<module>` for the eleven modules, `libs/contracts`, `libs/shared`.
Sprint 0 (common first): workspace, shared primitives, lint rules, global validation and error envelope, event envelope and outbox/idempotency types.
