import { CronTime, validateCronExpression } from 'cron';
import * as Joi from 'joi';

import { outboxRelayEnvSchema } from '@lib/platform/relay';

/** A cron expression the scheduler will accept (UTC); the message names the variable so a typo is found at boot. */
const cronExpression = Joi.string().custom((value: string, helpers) => {
  const result = validateCronExpression(value);
  if (!result.valid) return helpers.error('any.invalid');
  // Reuse the library to find the next two fire times: a gap under a minute is a typo, not a schedule.
  const [first, second] = new CronTime(value, 'UTC').sendAt(2);
  if (first === undefined || second === undefined || second.toMillis() - first.toMillis() < 60_000) return helpers.error('any.invalid');
  return value;
});

/** https only; a plain-http localhost stub is accepted in development and test (local provider stubs). */
const providerUrl = Joi.string()
  .uri({ scheme: ['http', 'https'] })
  .custom((value: string, helpers) => {
    const url = new URL(value);
    if (url.protocol === 'https:') return value;
    const ancestors = helpers.state.ancestors as Array<Record<string, unknown> | undefined>;
    const env = ancestors[0]?.['NODE_ENV'];
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return (env === 'development' || env === 'test') && local ? value : helpers.error('any.invalid');
  });

/** Real file locations, relative to the repo root (development-flow Step 2): app file first, then root. */
export const WORKERS_ENV_FILE_PATHS = ['apps/workers/.env', '.env'];

/**
 * Workers environment schema: the `workers` column of backend-coding-standards 6.2. Everything
 * marked required for `workers` is required here, even where the dependency is not wired yet.
 */
export const workersEnvSchema = Joi.object({
  // Relay keys (SERVICE_NAME, KAFKA_*, SCHEMA_REGISTRY_URL, OUTBOX_*, HEALTH_CACHE_MS) are defined once in libs/platform.
  ...outboxRelayEnvSchema({ serviceName: 'aliceut-workers' }),
  NODE_ENV: Joi.string().valid('development', 'test', 'production').required(),
  PORT_WORKERS: Joi.number().port().default(3001),
  LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'info', 'debug', 'trace').default('info'),
  LOG_SENSITIVE_KEYS: Joi.string().allow('').optional(),
  LOG_MAX_BODY_BYTES: Joi.number().integer().min(256).default(4096),
  METRICS_PATH: Joi.string().pattern(/^\//).default('/metrics'),
  // The probe budget must fit inside the total budget: a per-probe timeout above it could never fire.
  HEALTH_PROBE_TIMEOUT_MS: Joi.number().integer().min(100).default(2000),
  HEALTH_TOTAL_TIMEOUT_MS: Joi.number().integer().min(100).default(5000).min(Joi.ref('HEALTH_PROBE_TIMEOUT_MS')),
  // Scheduler check is down when the shortest-interval job has not ticked within this window.
  WORKERS_SCHEDULER_STALE_MS: Joi.number().integer().positive().default(180000),

  DATABASE_URL: Joi.string().uri().required(),
  MONGODB_URI: Joi.string().uri().required(),
  ELASTICSEARCH_NODE: Joi.string().uri().required(),
  // Health probe target only for now; the orphaned-image sweep (ADR-0004) will also use it.
  MINIO_ENDPOINT: Joi.string().default('localhost'),
  SMTP_HOST: Joi.string().default('localhost'),
  SMTP_PORT: Joi.number().port().default(1025),
  MINIO_PUBLIC_ENDPOINT: Joi.string().uri().default('http://localhost:9000'),
  LOGO_URL_TTL_SECONDS: Joi.number().integer().positive().max(604800).default(604800),
  // Must equal the api value: a shorter figure deletes revoked sessions before reuse detection ends.
  JWT_REFRESH_TTL_SECONDS: Joi.number().integer().positive().default(604800),
  // Search consumers (US-P-11): backoff between attempts of one message, how long a message may keep
  // retrying before it is dead-lettered, and the group session timeout.
  SEARCH_CONSUMER_RETRY_BASE_MS: Joi.number().integer().min(1).default(200),
  SEARCH_CONSUMER_RETRY_MAX_MS: Joi.number().integer().min(1).default(5000),
  SEARCH_CONSUMER_RETRY_WINDOW_MS: Joi.number().integer().min(1000).default(600000),
  SEARCH_CONSUMER_SESSION_TIMEOUT_MS: Joi.number().integer().min(6000).default(30000),
  // Workers DataSource: pool and server-side time limits (hung statements must not hold locks).
  DB_POOL_SIZE: Joi.number().integer().min(2).max(50).default(16),
  DB_CONNECT_TIMEOUT_MS: Joi.number().integer().min(500).default(5000),
  DB_STATEMENT_TIMEOUT_MS: Joi.number().integer().min(1000).default(30000),
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: Joi.number().integer().min(1000).default(60000),
  // FX rate refresh (US-P-19): hourly by default, UTC. The provider is keyless; a compatible one is an env change.
  FX_RATE_REFRESH_CRON: cronExpression.default('0 * * * *'),
  FX_PROVIDER_URL: providerUrl.default('https://open.er-api.com/v6/latest/USD'),
  FX_PROVIDER_TIMEOUT_MS: Joi.number().integer().min(1000).max(60000).default(10000),
  // Whole hours, the same schema as the api's value.
  FX_STALE_AFTER_HOURS: Joi.number().integer().min(1).default(24),
  // A provider update moving a stored USD rate by more than this factor (1.5 = 50%) is rejected whole.
  FX_MAX_MOVE_FACTOR: Joi.number().greater(1).default(1.5),
  // Run one refresh right after start-up when the stored rates are missing or older than an hour.
  FX_RATE_REFRESH_ON_START: Joi.boolean().default(true),
  CLEANUP_BATCH_SIZE: Joi.number().integer().min(1).max(10000).default(1000),
  CLEANUP_BATCH_PAUSE_MS: Joi.number().integer().min(0).default(50),
  CLEANUP_MAX_BATCHES_PER_RUN: Joi.number().integer().min(1).default(1000),
})
  .custom((env: Record<string, number>, helpers) => {
    if (env['OUTBOX_RETRY_BASE_MS']! > env['OUTBOX_RETRY_MAX_MS']!) {
      return helpers.message({
        custom: `OUTBOX_RETRY_BASE_MS (${env['OUTBOX_RETRY_BASE_MS']}) must not exceed OUTBOX_RETRY_MAX_MS (${env['OUTBOX_RETRY_MAX_MS']})`,
      });
    }
    // A pass holds its transaction for the deadline plus one send that may still be retrying; the
    // server-side idle-in-transaction limit must outlast that, or Postgres kills a healthy pass.
    const worstPassMs = env['OUTBOX_PASS_DEADLINE_MS']! + (env['KAFKA_PRODUCER_RETRIES']! + 1) * env['KAFKA_REQUEST_TIMEOUT_MS']!;
    if (env['DB_IDLE_IN_TRANSACTION_TIMEOUT_MS']! <= worstPassMs) {
      return helpers.message({
        custom:
          `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS (${env['DB_IDLE_IN_TRANSACTION_TIMEOUT_MS']}) must exceed OUTBOX_PASS_DEADLINE_MS + ` +
          `(KAFKA_PRODUCER_RETRIES + 1) * KAFKA_REQUEST_TIMEOUT_MS (${worstPassMs}), the longest a relay pass can hold its transaction`,
      });
    }
    if (env['SEARCH_CONSUMER_RETRY_BASE_MS']! > env['SEARCH_CONSUMER_RETRY_MAX_MS']!) {
      return helpers.message({
        custom: `SEARCH_CONSUMER_RETRY_BASE_MS (${env['SEARCH_CONSUMER_RETRY_BASE_MS']}) must not exceed SEARCH_CONSUMER_RETRY_MAX_MS (${env['SEARCH_CONSUMER_RETRY_MAX_MS']})`,
      });
    }
    // A consumer heartbeats between attempts; one wait plus one Elasticsearch call must fit well inside the session.
    if (env['SEARCH_CONSUMER_RETRY_MAX_MS']! * 3 > env['SEARCH_CONSUMER_SESSION_TIMEOUT_MS']!) {
      return helpers.message({
        custom: `SEARCH_CONSUMER_SESSION_TIMEOUT_MS (${env['SEARCH_CONSUMER_SESSION_TIMEOUT_MS']}) must be at least 3 x SEARCH_CONSUMER_RETRY_MAX_MS (${env['SEARCH_CONSUMER_RETRY_MAX_MS']}) so a retrying consumer is not evicted from its group`,
      });
    }
    return env;
  })
  .messages({ 'object.custom': '{{#error.message}}' });

/** Every variable that has no default and is required for `workers`. */
export const WORKERS_REQUIRED_VARS = [
  'NODE_ENV',
  'DATABASE_URL',
  'MONGODB_URI',
  'KAFKA_BROKERS',
  'SCHEMA_REGISTRY_URL',
  'ELASTICSEARCH_NODE',
] as const;

export const WORKERS_ENV_VALIDATION_OPTIONS = { abortEarly: false } as const;
