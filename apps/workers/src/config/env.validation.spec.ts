import { WORKERS_ENV_VALIDATION_OPTIONS, workersEnvSchema } from './env.validation';
import { buildWorkersTestEnv } from '../../../../tools/test-env';

const validate = (overrides: Record<string, string>) =>
  workersEnvSchema.validate(buildWorkersTestEnv(overrides), WORKERS_ENV_VALIDATION_OPTIONS);

describe('workers env: health and database settings', () => {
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
      DB_POOL_SIZE: 16,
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
  // allowUnknown: true unless validationOptions says otherwise, so a leftover OUTBOX_* variable in a workers
  // environment is silently ignored there, not rejected. This test pins the schema only.
  it('should not declare the relay settings in the schema: the relay is its own app', () => {
    expect(validate({ OUTBOX_BATCH_SIZE: '10' }).error?.details.map((d) => d.path[0])).toContain('OUTBOX_BATCH_SIZE');
  });
});
