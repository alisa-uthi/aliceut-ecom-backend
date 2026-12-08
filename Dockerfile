# syntax=docker/dockerfile:1
# Multi-target backend image (docker-compose-topology 7): `--target api` | `--target workers` | `--target pricing-fx-refresh`.
# Runtime stages copy node_modules from `prod-deps`, so devDependencies never reach an image.

ARG NODE_VERSION=22.12.0
FROM node:${NODE_VERSION}-alpine AS base
WORKDIR /app
ENV NX_DAEMON=false NX_NO_CLOUD=true CI=true

# ── Dependencies (cached on the lockfile alone) ───────────
FROM base AS deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts

# ── Build both apps through nx (tsc + tsc-alias) ──────────
FROM deps AS build
COPY . .
RUN npx nx run-many -t build -p api workers pricing --skip-nx-cache \
 && test -f dist/apps/api/apps/api/src/main.js \
 && test -f dist/apps/workers/apps/workers/src/main.js \
 && test -f dist/apps/pricing/apps/pricing/src/schedulers/fx-refresh/main.js

# ── Production dependencies only ──────────────────────────
FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts

# ── Shared runtime base ───────────────────────────────────
FROM node:${NODE_VERSION}-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
USER node

# ── API target ────────────────────────────────────────────
FROM runtime AS api
COPY --from=build --chown=node:node /app/dist/apps/api ./dist/apps/api
ENV PORT=3000 SERVICE_NAME=aliceut-api
EXPOSE 3000
# Probe: GET /api/v1/health (busybox wget ships in the alpine base).
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=5 \
  CMD wget -q --spider http://localhost:3000/api/v1/health || exit 1
CMD ["node", "dist/apps/api/apps/api/src/main.js"]

# ── Workers target ────────────────────────────────────────
FROM runtime AS workers
COPY --from=build --chown=node:node /app/dist/apps/workers ./dist/apps/workers
ENV PORT_WORKERS=3001 SERVICE_NAME=aliceut-workers
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD node -e "require('http').get('http://localhost:'+(process.env.PORT_WORKERS||3001)+'/api/v1/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
CMD ["node", "dist/apps/workers/apps/workers/src/main.js"]

# ── Pricing: FX refresh scheduler ─────────────────────────
FROM runtime AS pricing-fx-refresh
COPY --from=build --chown=node:node /app/dist/apps/pricing ./dist/apps/pricing
ENV PORT_PRICING_FX_REFRESH=3002 SERVICE_NAME=aliceut-pricing-fx-refresh
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
  CMD node -e "require('http').get('http://localhost:'+(process.env.PORT_PRICING_FX_REFRESH||3002)+'/api/v1/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
CMD ["node", "dist/apps/pricing/apps/pricing/src/schedulers/fx-refresh/main.js"]
