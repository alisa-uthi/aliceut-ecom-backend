import * as Joi from 'joi';

import { parseTrustProxy } from '@lib/shared';

const jwtSecret = Joi.string()
  .custom((value: string, helpers) => (Buffer.byteLength(value, 'utf8') >= 32 ? value : helpers.error('any.invalid')))
  .messages({ 'any.invalid': '{{#label}} must be at least 32 bytes' });

/** Comma-separated host:port list, e.g. `localhost:29092,broker2:9092`. */
const kafkaBrokers = Joi.string().pattern(/^[^\s:,]+:\d+(,[^\s:,]+:\d+)*$/);

/** An http(s) origin only: no userinfo, query or fragment (the host is part of every presigned signature). */
const publicOrigin = (httpsOnly: boolean): Joi.StringSchema =>
  Joi.string().custom((value: string, helpers) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return helpers.error('any.invalid');
    }
    const schemeOk = httpsOnly ? url.protocol === 'https:' : url.protocol === 'http:' || url.protocol === 'https:';
    const bare = url.username === '' && url.password === '' && url.search === '' && url.hash === '';
    return schemeOk && bare ? value : helpers.error('any.invalid');
  }).messages({ 'any.invalid': '{{#label}} must be an http(s) origin without credentials, query or fragment (https in production)' });

/** TRUST_PROXY: a hop count or a list of proxy IPs/CIDRs. `true` and anything unparseable fail the boot (parseTrustProxy). */
const trustProxy = Joi.string()
  .allow('')
  .custom((value: string, helpers) => {
    try {
      parseTrustProxy(value);
      return value;
    } catch {
      return helpers.error('any.invalid');
    }
  })
  .messages({ 'any.invalid': '{{#label}} must be a hop count (1-10) or a comma-separated list of proxy IPs or CIDR ranges; "true" is not allowed' });

/**
 * OAuth provider settings. Dev and test accept the compose placeholder (`change-me`): the routes then fail closed with the
 * spec's `oauth_error`. Production refuses a placeholder and requires an https callback URL, so a real deployment cannot boot
 * with sign-in silently dead.
 */
const oauthCredential = Joi.string().when('NODE_ENV', {
  is: 'production',
  then: Joi.string().invalid('change-me', 'changeme').min(8).required(),
  otherwise: Joi.string().required(),
});
const oauthCallbackUrl = (path: string): Joi.Schema =>
  Joi.when('NODE_ENV', {
    is: 'production',
    then: Joi.string().uri({ scheme: ['https'] }).required(),
    otherwise: Joi.string().uri({ scheme: ['http', 'https'] }).default(`http://localhost:3000/api/v1/auth/${path}/callback`),
  });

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
  FX_STALE_AFTER_HOURS: Joi.number().integer().min(1).default(36),
  MONGODB_URI: Joi.string().uri().required(),
  REDIS_URL: Joi.string().uri().optional(),
  REDIS_HOST: Joi.string().optional(),
  REDIS_PORT: Joi.number().port().default(6379),
  MINIO_ENDPOINT: Joi.string().required(),
  MINIO_ACCESS_KEY: Joi.string().required(),
  MINIO_SECRET_KEY: Joi.string().required(),
  // Production: required, https, no default. Elsewhere it defaults to the local compose port.
  MINIO_PUBLIC_ENDPOINT: Joi.when('NODE_ENV', {
    is: 'production',
    then: publicOrigin(true).required(),
    otherwise: publicOrigin(false).default('http://localhost:9000'),
  }),
  // Pinned signing region; presigning makes no network call.
  MINIO_REGION: Joi.string().default('us-east-1'),
  MINIO_PRODUCT_IMAGES_BUCKET: Joi.string().default('product-images'),
  MINIO_KYC_DOCS_BUCKET: Joi.string().default('kyc-documents'),
  MINIO_USER_ASSETS_BUCKET: Joi.string().default('user-assets'),
  // ET-01 email logo presign TTL (ADR-0023). Values above 604800 (the SigV4 ceiling) are clamped by the adapter.
  LOGO_URL_TTL_SECONDS: Joi.number().integer().positive().default(604800),
  AES_ENCRYPTION_KEY: Joi.string().hex().length(64).required(),
  JWT_SECRET: jwtSecret.required(),
  JWT_ISSUER: Joi.string().min(1).default('aliceut-ecom-api'),
  JWT_AUDIENCE: Joi.string().min(1).default('aliceut-ecom'),
  JWT_ACCESS_TTL_SECONDS: Joi.number().integer().positive().default(900),
  JWT_REFRESH_TTL_SECONDS: Joi.number().integer().positive().default(604800),
  // Concurrent argon2id operations (64 MiB each) and the callers allowed to wait for one; beyond that: 503 + Retry-After.
  AUTH_HASH_CONCURRENCY: Joi.number().integer().min(1).max(16).default(2),
  AUTH_HASH_QUEUE_LIMIT: Joi.number().integer().min(0).max(1000).default(32),
  // Login attempts per minute across every IP and account (a coarse flood ceiling, not the per-IP 10 per 15 min).
  AUTH_LOGIN_GLOBAL_PER_MINUTE: Joi.number().integer().min(1).default(600),
  // Registration hashing has its own lane (64 MiB each) so a register flood cannot starve login; beyond the queue: 503 + Retry-After.
  AUTH_REGISTER_HASH_CONCURRENCY: Joi.number().integer().min(1).max(8).default(1),
  AUTH_REGISTER_HASH_QUEUE_LIMIT: Joi.number().integer().min(0).max(200).default(8),
  // Registrations per minute across every IP (the per-IP 5 per 15 min is the primary limit).
  AUTH_REGISTER_GLOBAL_PER_MINUTE: Joi.number().integer().min(1).default(120),
  // Reset and change hashing lane (64 MiB each), separate from registration and login; beyond the queue: 503 + Retry-After.
  AUTH_RECOVERY_HASH_CONCURRENCY: Joi.number().integer().min(1).max(8).default(1),
  AUTH_RECOVERY_HASH_QUEUE_LIMIT: Joi.number().integer().min(0).max(200).default(8),
  // Forgot-password requests per minute across every IP and address (the per-IP and per-address limits are the primary ones).
  AUTH_FORGOT_GLOBAL_PER_MINUTE: Joi.number().integer().min(1).default(300),
  // Floor on the forgot-password response time, so a queued request and a silent no-op are not told apart by latency. 0 disables it.
  AUTH_FORGOT_MIN_RESPONSE_MS: Joi.number().integer().min(0).max(5000).default(250),
  // Provider (Google/Facebook) calls in flight at once; beyond it a callback fails fast with oauth_error.
  // Cart: most mutations of one buyer in flight in this process, and how long one waits for the buyer's lock (then 503 + Retry-After).
  CART_USER_MAX_INFLIGHT: Joi.number().integer().min(1).max(20).default(3),
  CART_LOCK_TIMEOUT_MS: Joi.number().integer().min(100).max(30000).default(2000),
  OAUTH_MAX_INFLIGHT: Joi.number().integer().min(1).max(1000).default(50),
  // Unset or 0: trust no proxy, so X-Forwarded-For is ignored. See apps/api/.env.example for the topologies.
  TRUST_PROXY: trustProxy.optional(),
  KAFKA_BROKERS: kafkaBrokers.required(),
  SCHEMA_REGISTRY_URL: Joi.string().uri().required(),
  ELASTICSEARCH_NODE: Joi.string().uri().required(),
  GOOGLE_CLIENT_ID: oauthCredential,
  GOOGLE_CLIENT_SECRET: oauthCredential,
  GOOGLE_CALLBACK_URL: oauthCallbackUrl('google'),
  FACEBOOK_APP_ID: oauthCredential,
  FACEBOOK_APP_SECRET: oauthCredential,
  FACEBOOK_CALLBACK_URL: oauthCallbackUrl('facebook'),
  ALLOWED_ORIGINS: Joi.when('NODE_ENV', { is: 'production', then: Joi.string().required(), otherwise: Joi.string().default('http://localhost:4200,http://localhost:4201,http://localhost:4202') }),
  BUYER_APP_URL: Joi.when('NODE_ENV', { is: 'production', then: Joi.string().uri().required(), otherwise: Joi.string().uri().default('http://localhost:4200') }),
  SELLER_APP_URL: Joi.string().uri().default('http://localhost:4201'),
  ADMIN_APP_URL: Joi.string().uri().default('http://localhost:4202'),
})
  .or('REDIS_URL', 'REDIS_HOST')
  .custom((env: Record<string, string | undefined>, helpers) => {
    // Production: the buyer app is https, its origin is allowed to call the API, and no allowed origin is a local one.
    if (env['NODE_ENV'] !== 'production') {
      return env;
    }
    const origins = (env['ALLOWED_ORIGINS'] ?? '').split(',').map((o) => o.trim()).filter((o) => o !== '');
    let buyerOrigin = '';
    try {
      const url = new URL(env['BUYER_APP_URL'] ?? '');
      buyerOrigin = url.protocol === 'https:' ? url.origin : '';
    } catch {
      buyerOrigin = '';
    }
    if (buyerOrigin === '') {
      return helpers.message({ custom: 'BUYER_APP_URL must be an https URL in production' });
    }
    if (!origins.includes(buyerOrigin)) {
      return helpers.message({ custom: 'the origin of BUYER_APP_URL must be listed in ALLOWED_ORIGINS in production' });
    }
    const local = origins.find((o) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:|\/|$)/i.test(o));
    return local === undefined ? env : helpers.message({ custom: 'ALLOWED_ORIGINS must not list a localhost origin in production' });
  });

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
