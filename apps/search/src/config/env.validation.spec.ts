import { SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS, searchConsumerEnvSchema } from './env.validation';
import { buildSearchConsumerTestEnv } from '../../../../tools/test-env';

const validate = (overrides: Record<string, string>) =>
  searchConsumerEnvSchema('aliceut-search-test').validate(buildSearchConsumerTestEnv(overrides), SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS);

describe('search consumer env: health and database settings', () => {
  it('should default the health cache to 2000 ms and accept 0 to disable it', () => {
    expect(validate({}).value).toMatchObject({ HEALTH_CACHE_MS: 2000 });
    expect(validate({ HEALTH_CACHE_MS: '0' }).error).toBeUndefined();
    expect(validate({ HEALTH_CACHE_MS: '-1' }).error).toBeDefined();
  });

  it('should reject a probe timeout above the total timeout (C5f cross-field rule)', () => {
    const { error } = validate({ HEALTH_PROBE_TIMEOUT_MS: '6000', HEALTH_TOTAL_TIMEOUT_MS: '5000' });

    expect(error?.details.map((d) => d.path[0])).toContain('HEALTH_TOTAL_TIMEOUT_MS');
  });

  it('should accept a probe timeout equal to or below the total timeout', () => {
    expect(validate({ HEALTH_PROBE_TIMEOUT_MS: '5000', HEALTH_TOTAL_TIMEOUT_MS: '5000' }).error).toBeUndefined();
    expect(validate({ HEALTH_PROBE_TIMEOUT_MS: '1000', HEALTH_TOTAL_TIMEOUT_MS: '5000' }).error).toBeUndefined();
  });

  it('should default the kafka producer timeouts and database limits', () => {
    expect(validate({}).value).toMatchObject({
      KAFKA_PRODUCER_RETRIES: 2,
      KAFKA_REQUEST_TIMEOUT_MS: 5000,
      KAFKA_CONNECTION_TIMEOUT_MS: 3000,
      DB_POOL_SIZE: 2,
      DB_CONNECT_TIMEOUT_MS: 5000,
      DB_STATEMENT_TIMEOUT_MS: 30000,
      DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: 60000,
    });
  });

  it.each([
    ['KAFKA_PRODUCER_RETRIES', '11'],
    ['KAFKA_PRODUCER_RETRIES', '0'],
    ['KAFKA_REQUEST_TIMEOUT_MS', '100'],
    ['DB_POOL_SIZE', '1'],
    ['DB_STATEMENT_TIMEOUT_MS', '10'],
  ])('should reject %s=%s as out of range', (name, value) => {
    expect(validate({ [name]: value }).error?.details.map((d) => d.path[0])).toContain(name);
  });

  // The schema itself rejects unknown keys when validated directly (Joi default). At boot, @nestjs/config sets
  // allowUnknown: true unless validationOptions says otherwise, so a leftover OUTBOX_* variable in a consumer
  // environment is silently ignored there, not rejected. This test pins the schema only.
  it('should not declare the relay settings in the schema: the relay is its own app', () => {
    expect(validate({ OUTBOX_BATCH_SIZE: '10' }).error?.details.map((d) => d.path[0])).toContain('OUTBOX_BATCH_SIZE');
  });
});

describe('search consumer env: ELASTICSEARCH_NODE', () => {
  it.each(['http://user:pw@elasticsearch:9200', 'http://user@elasticsearch:9200', 'http://:pw@elasticsearch:9200'])('should reject userinfo in %s', (node) => {
    const { error } = validate({ ELASTICSEARCH_NODE: node });

    expect(error?.message).toContain('must not contain a username or password');
  });

  it('should accept a plain node URL', () => {
    expect(validate({ ELASTICSEARCH_NODE: 'http://elasticsearch:9200' }).error).toBeUndefined();
  });
});

describe('search consumer env: identity', () => {
  it('should default SERVICE_NAME to the one the entry passes, and PORT_SEARCH_CONSUMER to 3010', () => {
    const { value } = searchConsumerEnvSchema('aliceut-search-offer-changed').validate(buildSearchConsumerTestEnv(), SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS);

    expect(value).toMatchObject({ SERVICE_NAME: 'aliceut-search-offer-changed', PORT_SEARCH_CONSUMER: 3010 });
  });

  it('should validate without the Mongo, MinIO or SMTP variables the old workers app held', () => {
    expect(Object.keys(buildSearchConsumerTestEnv())).not.toContain('MONGODB_URI');
    expect(validate({}).error).toBeUndefined();
  });
});
