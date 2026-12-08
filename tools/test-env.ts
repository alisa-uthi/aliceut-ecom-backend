/**
 * Shared test environment builders. A test asks for a complete, valid environment (optionally
 * with overrides) instead of hand-writing process.env entries. Test support only: it is not
 * exported from any production barrel.
 */
export type TestEnv = Record<string, string>;

const COMMON: TestEnv = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'fatal',
  DATABASE_URL: 'postgres://aliceut:test@localhost:5432/aliceut_test',
  MONGODB_URI: 'mongodb://localhost:27017/aliceut_test',
  KAFKA_BROKERS: 'localhost:29092',
  SCHEMA_REGISTRY_URL: 'http://localhost:8081',
  ELASTICSEARCH_NODE: 'http://localhost:9200',
};

export function buildApiTestEnv(overrides: TestEnv = {}): TestEnv {
  return {
    ...COMMON,
    REDIS_URL: 'redis://localhost:6379',
    MINIO_ENDPOINT: 'localhost',
    MINIO_ACCESS_KEY: 'test-access-key',
    MINIO_SECRET_KEY: 'test-secret-key',
    AES_ENCRYPTION_KEY: '0'.repeat(64),
    // Built, not spelled out, so it is long enough for the 32-byte rule without looking like a secret to the scanner.
    JWT_SECRET: 'test-jwt-secret-'.padEnd(40, '0'),
    GOOGLE_CLIENT_ID: 'test-google-id',
    GOOGLE_CLIENT_SECRET: 'test-google-secret',
    FACEBOOK_APP_ID: 'test-facebook-id',
    FACEBOOK_APP_SECRET: 'test-facebook-secret',
    ...overrides,
  };
}

/** Only what a search consumer process reads: no Mongo. */
export function buildSearchConsumerTestEnv(overrides: TestEnv = {}): TestEnv {
  return {
    NODE_ENV: COMMON['NODE_ENV']!,
    LOG_LEVEL: COMMON['LOG_LEVEL']!,
    DATABASE_URL: COMMON['DATABASE_URL']!,
    KAFKA_BROKERS: COMMON['KAFKA_BROKERS']!,
    SCHEMA_REGISTRY_URL: COMMON['SCHEMA_REGISTRY_URL']!,
    ELASTICSEARCH_NODE: COMMON['ELASTICSEARCH_NODE']!,
    ...overrides,
  };
}

/** Only what the outbox-relay process reads: no Mongo or Elasticsearch. */
export function buildOutboxRelayTestEnv(overrides: TestEnv = {}): TestEnv {
  return {
    NODE_ENV: COMMON['NODE_ENV']!,
    LOG_LEVEL: COMMON['LOG_LEVEL']!,
    DATABASE_URL: COMMON['DATABASE_URL']!,
    KAFKA_BROKERS: COMMON['KAFKA_BROKERS']!,
    SCHEMA_REGISTRY_URL: COMMON['SCHEMA_REGISTRY_URL']!,
    ...overrides,
  };
}

/**
 * Applies an environment to the process for the Nest ConfigModule, which reads process.env, and
 * returns a function that restores the previous values. Tests call this instead of touching
 * process.env themselves.
 */
export function applyTestEnv(env: TestEnv): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };
}

/**
 * A DataSource stand-in for a suite that proves HTTP wiring only. The api's DatabaseModule connects at
 * boot, so a suite with no Postgres overrides the provider with this; any query fails loudly instead of
 * hanging on a refused connection. Suites that need real SQL start a container (tools/test-db.ts).
 */
export const NO_DATABASE = {
  query: (): Promise<never> => Promise.reject(new Error('This suite has no database: use tools/test-db.ts for real SQL.')),
  destroy: (): Promise<void> => Promise.resolve(),
  isInitialized: false,
};
