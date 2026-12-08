import * as Joi from 'joi';

/** Real file locations, relative to the repo root: app file first, then root. */
export const PRICING_ENV_FILE_PATHS = ['apps/pricing/.env', '.env'];

export const PRICING_ENV_VALIDATION_OPTIONS = { abortEarly: false } as const;

/**
 * The keys every pricing entry needs: runtime, logging, metrics route, health budget and the Postgres
 * DataSource. An entry spreads these into its own schema and adds only what it reads itself, so no entry
 * is forced to carry another entry's variables.
 */
export function pricingBaseEnvSchema(options: { serviceName: string }): Record<string, Joi.Schema> {
  return {
    NODE_ENV: Joi.string().valid('development', 'test', 'production').required(),
    SERVICE_NAME: Joi.string().default(options.serviceName),
    LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'info', 'debug', 'trace').default('info'),
    LOG_SENSITIVE_KEYS: Joi.string().allow('').optional(),
    LOG_MAX_BODY_BYTES: Joi.number().integer().min(256).default(4096),
    METRICS_PATH: Joi.string().pattern(/^\//).default('/metrics'),
    // The probe budget must fit inside the total budget: a per-probe timeout above it could never fire.
    HEALTH_PROBE_TIMEOUT_MS: Joi.number().integer().min(100).default(2000),
    HEALTH_TOTAL_TIMEOUT_MS: Joi.number().integer().min(100).default(5000).min(Joi.ref('HEALTH_PROBE_TIMEOUT_MS')),
    HEALTH_CACHE_MS: Joi.number().integer().min(0).default(2000),
    DATABASE_URL: Joi.string().uri().required(),
    DB_POOL_SIZE: Joi.number().integer().min(2).max(50).default(16),
    DB_CONNECT_TIMEOUT_MS: Joi.number().integer().min(500).default(5000),
    DB_STATEMENT_TIMEOUT_MS: Joi.number().integer().min(1000).default(30000),
    DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: Joi.number().integer().min(1000).default(60000),
  };
}
