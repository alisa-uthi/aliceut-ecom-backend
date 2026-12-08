import * as Joi from 'joi';

import { outboxRelayEnvSchema } from '@lib/platform/relay';

/** Real file locations, relative to the repo root (development-flow Step 2): app file first, then root. */
export const OUTBOX_RELAY_ENV_FILE_PATHS = ['apps/outbox-relay/.env', '.env'];

/**
 * Environment of the outbox-relay process: only what it reads. Relay keys (SERVICE_NAME, KAFKA_*, SCHEMA_REGISTRY_URL,
 * OUTBOX_*, HEALTH_CACHE_MS) are defined once in libs/platform.
 */
export const outboxRelayAppEnvSchema = Joi.object({
  ...outboxRelayEnvSchema({ serviceName: 'aliceut-outbox-relay' }),
  NODE_ENV: Joi.string().valid('development', 'test', 'production').required(),
  PORT_OUTBOX_RELAY: Joi.number().port().default(3003),
  LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'info', 'debug', 'trace').default('info'),
  LOG_SENSITIVE_KEYS: Joi.string().allow('').optional(),
  LOG_MAX_BODY_BYTES: Joi.number().integer().min(256).default(4096),
  METRICS_PATH: Joi.string().pattern(/^\//).default('/metrics'),
  // The probe budget must fit inside the total budget: a per-probe timeout above it could never fire.
  HEALTH_PROBE_TIMEOUT_MS: Joi.number().integer().min(100).default(2000),
  HEALTH_TOTAL_TIMEOUT_MS: Joi.number().integer().min(100).default(5000).min(Joi.ref('HEALTH_PROBE_TIMEOUT_MS')),

  DATABASE_URL: Joi.string().uri().required(),
  // DataSource: pool and server-side time limits (a hung statement must not hold the relay's advisory lock).
  DB_POOL_SIZE: Joi.number().integer().min(2).max(50).default(4),
  DB_CONNECT_TIMEOUT_MS: Joi.number().integer().min(500).default(5000),
  DB_STATEMENT_TIMEOUT_MS: Joi.number().integer().min(1000).default(30000),
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: Joi.number().integer().min(1000).default(60000),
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
    return env;
  })
  .messages({ 'object.custom': '{{#error.message}}' });

/** Every variable that has no default and is required. */
export const OUTBOX_RELAY_REQUIRED_VARS = ['NODE_ENV', 'DATABASE_URL', 'KAFKA_BROKERS', 'SCHEMA_REGISTRY_URL'] as const;

export const OUTBOX_RELAY_ENV_VALIDATION_OPTIONS = { abortEarly: false } as const;
