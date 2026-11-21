# aliceut-ecom-backend

NestJS modular monolith (Nx, npm, Node 22). Specs live in the sibling `aliceut-ecom-document` repo and are canonical; see `CLAUDE.md`.

```
npm ci
npm run typecheck   # tsc --noEmit
npm run lint        # nx run-many -t lint
npm test            # nx run-many -t test (coverage floors enforced per project)
npm run build
```

Layout: `apps/api` (HTTP), `apps/workers` (health only for now), `libs/<module>` for the eleven modules, `libs/contracts`, `libs/shared`.
Sprint 0 (common first): workspace, shared primitives, lint rules, global validation and error envelope, event envelope and outbox/idempotency types.
