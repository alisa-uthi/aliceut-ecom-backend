# syntax=docker/dockerfile:1
# One parameterized image per runtime entry point:
#   docker build --target entry --build-arg ENTRY_IMAGE=<image> [--build-arg HEALTH_PORT=..] .
# Entries come from the file tree (`node tools/ci/list-entries.mjs`); the bundle comes from `tools/ci/build-entry.mjs`.
# The runtime stage copies node_modules from `prod-deps`, so devDependencies never reach an image.

ARG NODE_VERSION=22.12.0
FROM node:${NODE_VERSION}-alpine AS base
WORKDIR /app
ENV NX_DAEMON=false NX_NO_CLOUD=true CI=true

# ── Dependencies (cached on the lockfile alone) ───────────
FROM base AS deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts

# ── Bundle ONE entry point (esbuild + tsc decorator metadata) ──
FROM deps AS entry-build
ARG ENTRY_IMAGE
COPY . .
RUN test -n "${ENTRY_IMAGE}" || { echo "pass --build-arg ENTRY_IMAGE=<image> (node tools/ci/list-entries.mjs lists them)"; exit 1; } \
 && node tools/ci/build-entry.mjs --image="${ENTRY_IMAGE}" \
 && test -f "dist/entries/${ENTRY_IMAGE}/main.js"

# ── Production dependencies only ──────────────────────────
FROM base AS prod-deps
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts

# ── Shared runtime base ───────────────────────────────────
FROM node:${NODE_VERSION}-alpine AS runtime
WORKDIR /app
# UV_THREADPOOL_SIZE: argon2id runs on the libuv pool (4 lanes per hash, 64 MiB each). The default pool of 4 would let one
# login starve fs, DNS and every other pool user. 16 covers the capped hash concurrency (AUTH_HASH_CONCURRENCY, default 2)
# with room to spare. Memory: peak hashing memory is AUTH_HASH_CONCURRENCY x 64 MiB on top of the process baseline.
ENV NODE_ENV=production UV_THREADPOOL_SIZE=16
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
USER node

# ── The entry image ───────────────────────────────────────
# Holds only this entry's bundle, sourcemap and externals.json (the packages the bundle requires, for the CI smoke).
# HEALTH_PORT is baked into the probe, and into the env var PORT every process reads its listen port from.
FROM runtime AS entry
ARG ENTRY_IMAGE
ARG HEALTH_PORT=3000
ARG HEALTH_PATH=/api/v1/health
ARG SERVICE_NAME
COPY --from=entry-build --chown=node:node /app/dist/entries/${ENTRY_IMAGE}/ ./dist/
ENV HEALTH_PORT=${HEALTH_PORT} HEALTH_PATH=${HEALTH_PATH} SERVICE_NAME=${SERVICE_NAME:-aliceut-${ENTRY_IMAGE}}
ENV PORT=${HEALTH_PORT}
EXPOSE ${HEALTH_PORT}
# One timing for every entry (the old per-target values differed: api 60s/5 retries, the others 30s/3).
# Busybox wget (no node start-up per probe) on the numeric port baked from HEALTH_PORT. HEALTHCHECK flags cannot
# take build args, so the timing is one value.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=5 \
  CMD wget -q --spider http://127.0.0.1:${HEALTH_PORT}${HEALTH_PATH} || exit 1
# WORKDIR stays /app so relative env-file paths (.env, apps/*/.env) resolve as before.
CMD ["node", "--enable-source-maps", "dist/main.js"]

# ── Named aliases for docker-compose ──────────────────────
# `target: api|pricing-fx-refresh|outbox-relay` keeps working (the search consumers use `target: entry` with their own ENTRY_IMAGE); the image is chosen with ENTRY_IMAGE and the health
# args, which docker-compose.yml passes. Without ENTRY_IMAGE the build fails loudly.
FROM entry AS api
FROM entry AS pricing-fx-refresh
FROM entry AS outbox-relay
