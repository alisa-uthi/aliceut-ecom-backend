#!/usr/bin/env node
'use strict';
/**
 * Registers libs/contracts/avro/<topic>.avsc as the `<topic>-value` subject (ADR-0012,
 * conventions/kafka-events.md section 2). The only code that writes to a Schema Registry.
 *
 * Per subject: set compatibility BACKWARD, skip a schema that is already registered, test a
 * changed schema against the latest version and refuse it when incompatible, then register.
 * Idempotent. Plain Node (>= 18, global fetch), no dependencies: docker/schema-init runs it
 * from a bind mount on node:alpine, where node_modules does not exist.
 *
 * Environment:
 *   SCHEMA_REGISTRY_URL   default http://localhost:8081
 *   AVRO_SCHEMA_DIR       default <repo>/libs/contracts/avro
 *   AVRO_SUBJECT_PREFIX   optional, prepended to every subject (throwaway verification only)
 *   AVRO_REGISTER_DEADLINE_MS   total time for the whole run, default 60000
 *
 * Exit code 0 when every subject is registered or already current; 1 otherwise.
 */
const fs = require('node:fs');
const path = require('node:path');

const COMPATIBILITY = 'BACKWARD';
const CONTENT_TYPE = 'application/vnd.schemaregistry.v1+json';
const NOT_FOUND = new Set([404]);

function trimSlash(url) {
  return url.replace(/\/+$/, '');
}

const DEFAULTS = { timeoutMs: 10_000, retries: 3, retryBaseMs: 500 };
/** AVRO_REGISTER_DEADLINE_MS: the whole run, however many subjects and retries. */
const DEFAULT_DEADLINE_MS = 60_000;
const SERVER_ERROR_FLOOR = 500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A failed call worth repeating: the registry was unreachable or timed out, or answered 5xx. */
class TransientError extends Error {}

/**
 * A transient fault that outlasted its retries. The registry is shared by every subject, so this is a
 * fault of the registry and not of one subject: the run stops instead of repeating the same retries
 * for each of the remaining subjects.
 */
class RegistryUnavailableError extends Error {}

/** The run's total deadline passed. */
class DeadlineExceededError extends Error {}

async function attempt(baseUrl, method, route, body, okStatuses, timeoutMs) {
  let res;
  let text;
  try {
    res = await fetch(`${trimSlash(baseUrl)}${route}`, {
      method,
      headers: { 'Content-Type': CONTENT_TYPE, Accept: CONTENT_TYPE },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (err) {
    // fetch rejects for DNS/connect/reset failures and the timeout signal: all are transport faults.
    throw new TransientError(`${method} ${route} -> ${err instanceof Error ? err.message : String(err)}`);
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok && !(okStatuses && okStatuses.has(res.status))) {
    const detail = json && json.message ? json.message : text;
    const message = `${method} ${route} -> HTTP ${res.status}: ${detail}`;
    throw res.status >= SERVER_ERROR_FLOOR ? new TransientError(message) : new Error(message);
  }
  return { status: res.status, json };
}

/**
 * One registry call with a per-request timeout (default 10 s) and up to 3 retries on transport
 * errors and 5xx, backing off 500 ms, 1 s, 2 s. A 4xx is the caller's mistake and is never retried.
 */
async function call(baseUrl, method, route, body, okStatuses, options) {
  const { timeoutMs, retries, retryBaseMs, deadlineAt } = { ...DEFAULTS, ...options };
  for (let tries = 0; ; tries += 1) {
    const left = deadlineAt === undefined ? Infinity : deadlineAt - Date.now();
    if (left <= 0) throw new DeadlineExceededError(`${method} ${route} -> the run's deadline passed`);
    try {
      return await attempt(baseUrl, method, route, body, okStatuses, Math.min(timeoutMs, left));
    } catch (err) {
      if (!(err instanceof TransientError)) throw err;
      if (tries >= retries) throw new RegistryUnavailableError(err.message);
      await sleep(Math.min(retryBaseMs * 2 ** tries, Math.max(left, 0)));
    }
  }
}

/** Object keys sorted at every level (array order kept): two spellings of one schema compare equal. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  }
  return value;
}

function sameSchema(a, b) {
  try {
    return JSON.stringify(canonical(JSON.parse(a))) === JSON.stringify(canonical(JSON.parse(b)));
  } catch {
    return a === b;
  }
}

/** Minified JSON string, which is what the registry expects in the `schema` field. */
function loadSchemas(dir, prefix) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.avsc'))
    .sort();
  return files.map((file) => {
    const topic = path.basename(file, '.avsc');
    const schema = JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
    return { topic, subject: `${prefix || ''}${topic}-value`, schema };
  });
}

/**
 * Sets the subject's compatibility level only when it differs. GET /config/{subject} with
 * defaultToGlobal=false answers 404 for a subject that has no level of its own yet.
 */
async function ensureCompatibility(baseUrl, enc, options) {
  const current = await call(baseUrl, 'GET', `/config/${enc}?defaultToGlobal=false`, undefined, NOT_FOUND, options);
  if (current.status === 200 && current.json && current.json.compatibilityLevel === COMPATIBILITY) return;
  await call(baseUrl, 'PUT', `/config/${enc}`, { compatibility: COMPATIBILITY }, undefined, options);
}

/**
 * Returns one of: registered | unchanged | incompatible. Throws on transport errors that outlast
 * the retries.
 *
 * "Unchanged" means the file equals the LATEST registered version. A schema that merely matches
 * some earlier version is NOT unchanged: POST /subjects/{subject} answers 200 for any version it
 * has ever seen, so using it would report a revert to an old schema as a no-op and leave the new
 * one live. Such a schema goes through the compatibility check against the latest like any other.
 */
async function registerOne(baseUrl, { subject, schema }, options) {
  const enc = encodeURIComponent(subject);
  await ensureCompatibility(baseUrl, enc, options);

  const latest = await call(baseUrl, 'GET', `/subjects/${enc}/versions/latest`, undefined, NOT_FOUND, options);
  if (latest.status === 200) {
    if (latest.json && typeof latest.json.schema === 'string' && sameSchema(latest.json.schema, schema)) {
      return { outcome: 'unchanged', id: latest.json.id };
    }
    const check = await call(baseUrl, 'POST', `/compatibility/subjects/${enc}/versions/latest`, { schema }, undefined, options);
    if (!check.json || check.json.is_compatible !== true) return { outcome: 'incompatible' };
  }
  const created = await call(baseUrl, 'POST', `/subjects/${enc}/versions`, { schema }, undefined, options);
  // Confluent answers POST /versions for a schema it has seen before with that OLD version's id and
  // registers nothing, so the call succeeding does not mean the file is now the latest. Read it back.
  const after = await call(baseUrl, 'GET', `/subjects/${enc}/versions/latest`, undefined, undefined, options);
  if (!after.json || typeof after.json.schema !== 'string' || !sameSchema(after.json.schema, schema)) {
    throw new Error(
      `registered ${subject} but its latest version is not the file's schema (the registry returned the id of an earlier version); ` +
        'the committed schema is not live',
    );
  }
  return { outcome: 'registered', id: created.json && created.json.id };
}

async function registerAll({ registryUrl, schemaDir, subjectPrefix, log, http, deadlineMs = DEFAULT_DEADLINE_MS }) {
  const schemas = loadSchemas(schemaDir, subjectPrefix);
  if (schemas.length === 0) throw new Error(`no .avsc files in ${schemaDir}`);
  const deadlineAt = Date.now() + deadlineMs;
  const options = { ...http, deadlineAt };
  const results = [];
  let aborted;
  for (const entry of schemas) {
    if (aborted) {
      // Not tried: the registry is down or the deadline passed, which no later subject can change.
      results.push({ subject: entry.subject, outcome: 'error', error: `not attempted: ${aborted}` });
      if (log) log(`${'error'.padEnd(12)} ${entry.subject} (not attempted: ${aborted})`);
      continue;
    }
    let result;
    try {
      result = await registerOne(registryUrl, entry, options);
    } catch (err) {
      result = { outcome: 'error', error: err instanceof Error ? err.message : String(err) };
      if (err instanceof RegistryUnavailableError || err instanceof DeadlineExceededError) {
        aborted = err instanceof DeadlineExceededError ? 'the run deadline passed' : 'the registry is unavailable';
      }
    }
    results.push({ subject: entry.subject, ...result });
    if (log) log(`${result.outcome.padEnd(12)} ${entry.subject}${result.error ? ` (${result.error})` : ''}`);
  }
  const failed = results.filter((r) => r.outcome === 'incompatible' || r.outcome === 'error');
  return { results, ok: failed.length === 0 };
}

async function main() {
  const registryUrl = process.env.SCHEMA_REGISTRY_URL || 'http://localhost:8081';
  const schemaDir =
    process.env.AVRO_SCHEMA_DIR || path.resolve(__dirname, '..', '..', 'libs', 'contracts', 'avro');
  const subjectPrefix = process.env.AVRO_SUBJECT_PREFIX || '';
  const log = (line) => process.stdout.write(`schema-register: ${line}\n`);
  const deadlineMs = Number(process.env.AVRO_REGISTER_DEADLINE_MS || DEFAULT_DEADLINE_MS);
  const { results, ok } = await registerAll({ registryUrl, schemaDir, subjectPrefix, log, deadlineMs });
  const count = (o) => results.filter((r) => r.outcome === o).length;
  log(
    `${results.length} subjects: ${count('registered')} registered, ${count('unchanged')} unchanged, ` +
      `${count('incompatible')} incompatible, ${count('error')} errors`,
  );
  if (!ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`schema-register: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

module.exports = { loadSchemas, registerOne, registerAll, COMPATIBILITY, DEFAULTS, DEFAULT_DEADLINE_MS };
