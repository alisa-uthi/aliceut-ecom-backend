import * as Joi from 'joi';

/** Real file locations, relative to the repo root (development-flow Step 2): app file first, then root. */
export const WORKERS_ENV_FILE_PATHS = ['apps/workers/.env', '.env'];

/** Workers environment schema (coding standards 6.2, `workers` column). */
export const workersEnvSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').required(),
  SERVICE_NAME: Joi.string().default('aliceut-workers'),
  PORT_WORKERS: Joi.number().port().default(3001),
  LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'info', 'debug', 'trace').default('info'),
  LOG_SENSITIVE_KEYS: Joi.string().allow('').optional(),
  LOG_MAX_BODY_BYTES: Joi.number().integer().min(256).default(4096),
  METRICS_PATH: Joi.string().pattern(/^\//).default('/metrics'),

  // Declared now, required when the dependency is wired.
  DATABASE_URL: Joi.string().uri().optional(),
  MONGODB_URI: Joi.string().uri().optional(),
  KAFKA_BROKERS: Joi.string().optional(),
  SCHEMA_REGISTRY_URL: Joi.string().uri().optional(),
  ELASTICSEARCH_NODE: Joi.string().uri().optional(),
  MINIO_PUBLIC_ENDPOINT: Joi.string().uri().default('http://localhost:9000'),
  LOGO_URL_TTL_SECONDS: Joi.number().integer().positive().max(604800).default(604800),
  JWT_REFRESH_TTL_SECONDS: Joi.number().integer().positive().default(604800),
  OUTBOX_POLL_INTERVAL_MS: Joi.number().integer().positive().default(500),
  CLEANUP_BATCH_SIZE: Joi.number().integer().min(1).max(10000).default(1000),
  CLEANUP_BATCH_PAUSE_MS: Joi.number().integer().min(0).default(50),
  CLEANUP_MAX_BATCHES_PER_RUN: Joi.number().integer().min(1).default(1000),
});

export const WORKERS_ENV_VALIDATION_OPTIONS = { abortEarly: false } as const;
