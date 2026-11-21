import * as Joi from 'joi';

const jwtSecret = Joi.string()
  .custom((value: string, helpers) => (Buffer.byteLength(value, 'utf8') >= 32 ? value : helpers.error('any.invalid')))
  .messages({ 'any.invalid': '{{#label}} must be at least 32 bytes' });

/** Real file locations, relative to the repo root (development-flow Step 2): app file first, then root. */
export const API_ENV_FILE_PATHS = ['apps/api/.env', '.env'];

/**
 * API environment schema (backend-coding-standards 6.1 / 6.2).
 *
 * Sprint 0 wires no database, broker or store, so only the variables the process uses today are
 * required. Infrastructure variables are declared and format-checked but optional; each becomes
 * `.required()` in the same commit that wires the dependency that reads it.
 */
export const apiEnvSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').required(),
  SERVICE_NAME: Joi.string().default('aliceut-api'),
  PORT: Joi.number().port().default(3000),
  LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'info', 'debug', 'trace').default('info'),
  LOG_SENSITIVE_KEYS: Joi.string().allow('').optional(),
  LOG_MAX_BODY_BYTES: Joi.number().integer().min(256).default(4096),
  METRICS_PATH: Joi.string().pattern(/^\//).default('/metrics'),

  // Declared now, required when their module is wired.
  DATABASE_URL: Joi.string().uri().optional(),
  MONGODB_URI: Joi.string().uri().optional(),
  REDIS_URL: Joi.string().uri().optional(),
  REDIS_HOST: Joi.string().optional(),
  REDIS_PORT: Joi.number().port().default(6379),
  MINIO_ENDPOINT: Joi.string().optional(),
  MINIO_ACCESS_KEY: Joi.string().optional(),
  MINIO_SECRET_KEY: Joi.string().optional(),
  MINIO_PUBLIC_ENDPOINT: Joi.string().uri().default('http://localhost:9000'),
  AES_ENCRYPTION_KEY: Joi.string().hex().length(64).optional(),
  JWT_SECRET: jwtSecret.optional(),
  JWT_ACCESS_TTL_SECONDS: Joi.number().integer().positive().default(900),
  JWT_REFRESH_TTL_SECONDS: Joi.number().integer().positive().default(604800),
  KAFKA_BROKERS: Joi.string().optional(),
  SCHEMA_REGISTRY_URL: Joi.string().uri().optional(),
  ELASTICSEARCH_NODE: Joi.string().uri().optional(),
  GOOGLE_CLIENT_ID: Joi.string().optional(),
  GOOGLE_CLIENT_SECRET: Joi.string().optional(),
  FACEBOOK_APP_ID: Joi.string().optional(),
  FACEBOOK_APP_SECRET: Joi.string().optional(),
  ALLOWED_ORIGINS: Joi.string().default('http://localhost:4200,http://localhost:4201,http://localhost:4202'),
  BUYER_APP_URL: Joi.string().uri().default('http://localhost:4200'),
  SELLER_APP_URL: Joi.string().uri().default('http://localhost:4201'),
  ADMIN_APP_URL: Joi.string().uri().default('http://localhost:4202'),
});

export const API_ENV_VALIDATION_OPTIONS = { abortEarly: false } as const;
