import * as Joi from 'joi';

import { kafkaProducerEnvSchema } from '@lib/platform/relay';

/** Real file locations, relative to the repo root (development-flow Step 2): app file first, then root. */
export const SEARCH_CONSUMER_ENV_FILE_PATHS = ['apps/search/.env', '.env'];

/**
 * Environment of one search consumer process (every `consumers/<topic>` entry reads the same variables; only the
 * default SERVICE_NAME differs). Only what the process reads: Postgres (dedupe store and the index bootstrap lock),
 * Kafka and the Schema Registry, Elasticsearch.
 */
export function searchConsumerEnvSchema(serviceName: string): Joi.ObjectSchema {
  return Joi.object({
    // Kafka producer and Schema Registry keys (used by the consumers' dead-letter publisher) are defined once in libs/platform.
    ...kafkaProducerEnvSchema(),
    SERVICE_NAME: Joi.string().default(serviceName),
    // Report cache and single-flight window for GET /health; 0 disables the cache.
    HEALTH_CACHE_MS: Joi.number().integer().min(0).default(2000),
    NODE_ENV: Joi.string().valid('development', 'test', 'production').required(),
    // All consumer entries share one port variable: every process runs in its own container (own network namespace).
    PORT_SEARCH_CONSUMER: Joi.number().port().default(3010),
    LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'info', 'debug', 'trace').default('info'),
    LOG_SENSITIVE_KEYS: Joi.string().allow('').optional(),
    LOG_MAX_BODY_BYTES: Joi.number().integer().min(256).default(4096),
    METRICS_PATH: Joi.string().pattern(/^\//).default('/metrics'),
    // The probe budget must fit inside the total budget: a per-probe timeout above it could never fire.
    HEALTH_PROBE_TIMEOUT_MS: Joi.number().integer().min(100).default(2000),
    HEALTH_TOTAL_TIMEOUT_MS: Joi.number().integer().min(100).default(5000).min(Joi.ref('HEALTH_PROBE_TIMEOUT_MS')),

    DATABASE_URL: Joi.string().uri().required(),
    // No userinfo: a credential in the URL would reach logs, probe reasons and error text. Elasticsearch auth is a production-readiness item.
    ELASTICSEARCH_NODE: Joi.string()
      .uri()
      .required()
      .custom((value: string, helpers) => {
        const url = new URL(value);
        return url.username !== '' || url.password !== '' ? helpers.message({ custom: 'ELASTICSEARCH_NODE must not contain a username or password' }) : value;
      }),
    // Search consumers (US-P-11): backoff between attempts of one message, how long a message may keep
    // retrying before it is dead-lettered, and the group session timeout.
    SEARCH_CONSUMER_RETRY_BASE_MS: Joi.number().integer().min(1).default(200),
    SEARCH_CONSUMER_RETRY_MAX_MS: Joi.number().integer().min(1).default(5000),
    SEARCH_CONSUMER_RETRY_WINDOW_MS: Joi.number().integer().min(1000).default(600000),
    SEARCH_CONSUMER_SESSION_TIMEOUT_MS: Joi.number().integer().min(6000).default(30000),
    // DataSource: pool and server-side time limits (hung statements must not hold locks). One consumer per process
    // needs few connections: the dedupe store and, at start-up, the bootstrap lock (one dedicated connection). 12 processes x pool must stay below Postgres max_connections.
    DB_POOL_SIZE: Joi.number().integer().min(2).max(50).default(2),
    DB_CONNECT_TIMEOUT_MS: Joi.number().integer().min(500).default(5000),
    DB_STATEMENT_TIMEOUT_MS: Joi.number().integer().min(1000).default(30000),
    DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: Joi.number().integer().min(1000).default(60000),
  })
    .custom((env: Record<string, number>, helpers) => {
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
}

/** Every variable that has no default and is required. */
export const SEARCH_CONSUMER_REQUIRED_VARS = ['NODE_ENV', 'DATABASE_URL', 'KAFKA_BROKERS', 'SCHEMA_REGISTRY_URL', 'ELASTICSEARCH_NODE'] as const;

export const SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS = { abortEarly: false } as const;
