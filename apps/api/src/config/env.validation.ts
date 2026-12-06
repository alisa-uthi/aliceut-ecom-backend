import * as Joi from 'joi';

const jwtSecret = Joi.string()
  .custom((value: string, helpers) => (Buffer.byteLength(value, 'utf8') >= 32 ? value : helpers.error('any.invalid')))
  .messages({ 'any.invalid': '{{#label}} must be at least 32 bytes' });

/** Comma-separated host:port list, e.g. `localhost:29092,broker2:9092`. */
const kafkaBrokers = Joi.string().pattern(/^[^\s:,]+:\d+(,[^\s:,]+:\d+)*$/);

/** Real file locations, relative to the repo root (development-flow Step 2): app file first, then root. */
export const API_ENV_FILE_PATHS = ['apps/api/.env', '.env'];

/**
 * API environment schema: backend-coding-standards 6.1 and the `api` column of 6.2. Everything
 * the table marks required for `api` is required here, even where the dependency is not wired
 * yet, so a misconfigured environment fails at boot rather than when its module lands.
 * Redis is configured by REDIS_URL or by REDIS_HOST (+ REDIS_PORT); one of the two is required.
 */
export const apiEnvSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').required(),
  SERVICE_NAME: Joi.string().default('aliceut-api'),
  PORT: Joi.number().port().default(3000),
  LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'info', 'debug', 'trace').default('info'),
  LOG_SENSITIVE_KEYS: Joi.string().allow('').optional(),
  LOG_MAX_BODY_BYTES: Joi.number().integer().min(256).default(4096),
  METRICS_PATH: Joi.string().pattern(/^\//).default('/metrics'),
  HEALTH_PROBE_TIMEOUT_MS: Joi.number().integer().min(100).default(2000),
  HEALTH_TOTAL_TIMEOUT_MS: Joi.number().integer().min(100).default(5000).min(Joi.ref('HEALTH_PROBE_TIMEOUT_MS')),
  // Report cache and single-flight window for GET /health; 0 disables the cache.
  HEALTH_CACHE_MS: Joi.number().integer().min(0).default(2000),

  DATABASE_URL: Joi.string().uri().required(),
  // Api DataSource: pool and server-side time limits (a hung statement must not hold a connection).
  DB_POOL_SIZE: Joi.number().integer().min(2).max(50).default(10),
  DB_CONNECT_TIMEOUT_MS: Joi.number().integer().min(500).default(5000),
  DB_STATEMENT_TIMEOUT_MS: Joi.number().integer().min(1000).default(30000),
  DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: Joi.number().integer().min(1000).default(60000),
  // A stored FX rate older than this many hours is still returned, marked stale (api-design/pricing.md).
  FX_STALE_AFTER_HOURS: Joi.number().integer().min(1).default(24),
  MONGODB_URI: Joi.string().uri().required(),
  REDIS_URL: Joi.string().uri().optional(),
  REDIS_HOST: Joi.string().optional(),
  REDIS_PORT: Joi.number().port().default(6379),
  MINIO_ENDPOINT: Joi.string().required(),
  MINIO_ACCESS_KEY: Joi.string().required(),
  MINIO_SECRET_KEY: Joi.string().required(),
  MINIO_PUBLIC_ENDPOINT: Joi.string().uri().default('http://localhost:9000'),
  AES_ENCRYPTION_KEY: Joi.string().hex().length(64).required(),
  JWT_SECRET: jwtSecret.required(),
  JWT_ACCESS_TTL_SECONDS: Joi.number().integer().positive().default(900),
  JWT_REFRESH_TTL_SECONDS: Joi.number().integer().positive().default(604800),
  KAFKA_BROKERS: kafkaBrokers.required(),
  SCHEMA_REGISTRY_URL: Joi.string().uri().required(),
  ELASTICSEARCH_NODE: Joi.string().uri().required(),
  GOOGLE_CLIENT_ID: Joi.string().required(),
  GOOGLE_CLIENT_SECRET: Joi.string().required(),
  FACEBOOK_APP_ID: Joi.string().required(),
  FACEBOOK_APP_SECRET: Joi.string().required(),
  ALLOWED_ORIGINS: Joi.string().default('http://localhost:4200,http://localhost:4201,http://localhost:4202'),
  BUYER_APP_URL: Joi.string().uri().default('http://localhost:4200'),
  SELLER_APP_URL: Joi.string().uri().default('http://localhost:4201'),
  ADMIN_APP_URL: Joi.string().uri().default('http://localhost:4202'),
}).or('REDIS_URL', 'REDIS_HOST');

/** Every variable that has no default and is required for `api`; Redis is the either-or pair. */
export const API_REQUIRED_VARS = [
  'NODE_ENV',
  'DATABASE_URL',
  'MONGODB_URI',
  'MINIO_ENDPOINT',
  'MINIO_ACCESS_KEY',
  'MINIO_SECRET_KEY',
  'AES_ENCRYPTION_KEY',
  'JWT_SECRET',
  'KAFKA_BROKERS',
  'SCHEMA_REGISTRY_URL',
  'ELASTICSEARCH_NODE',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'FACEBOOK_APP_ID',
  'FACEBOOK_APP_SECRET',
] as const;

export const API_ENV_VALIDATION_OPTIONS = { abortEarly: false } as const;
