import { WORKERS_ENV_VALIDATION_OPTIONS, workersEnvSchema } from './env.validation';
import { buildWorkersTestEnv } from '../../../../tools/test-env';


const validate = (overrides: Record<string, string>) =>
  workersEnvSchema.validate(buildWorkersTestEnv(overrides), WORKERS_ENV_VALIDATION_OPTIONS);

describe('workers env: health and relay settings', () => {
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

  it('should default the relay deadline, kafka timeouts and database limits', () => {
    expect(validate({}).value).toMatchObject({
      OUTBOX_PASS_DEADLINE_MS: 3000,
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
    ['OUTBOX_PASS_DEADLINE_MS', '50'],
    ['KAFKA_PRODUCER_RETRIES', '11'],
    ['KAFKA_REQUEST_TIMEOUT_MS', '100'],
    ['DB_POOL_SIZE', '1'],
    ['DB_STATEMENT_TIMEOUT_MS', '10'],
    ['OUTBOX_MISSING_SCHEMA_MAX_PASSES', '0'],
    ['OUTBOX_STOP_TIMEOUT_MS', '9501'],
    ['OUTBOX_STOP_TIMEOUT_MS', '99'],
  ])('should reject %s=%s as out of range', (name, value) => {
    expect(validate({ [name]: value }).error?.details.map((d) => d.path[0])).toContain(name);
  });

  it('should default the missing-schema budget to 20 passes and the stop timeout to 8 s, below the 10 s Docker grace', () => {
    expect(validate({}).value).toMatchObject({ OUTBOX_MISSING_SCHEMA_MAX_PASSES: 20, OUTBOX_STOP_TIMEOUT_MS: 8000 });
  });

  describe('KAFKA_PRODUCER_RETRIES (item 2)', () => {
    it('should reject 0: kafkajs throws for an idempotent producer with no retries', () => {
      expect(validate({ KAFKA_PRODUCER_RETRIES: '0' }).error?.details.map((d) => d.path[0])).toContain('KAFKA_PRODUCER_RETRIES');
    });

    it('should accept 1 as the floor and the default of 2', () => {
      expect(validate({ KAFKA_PRODUCER_RETRIES: '1' }).error).toBeUndefined();
      expect(validate({}).value).toMatchObject({ KAFKA_PRODUCER_RETRIES: 2 });
    });
  });

  describe('cross-field rules (item 2)', () => {
    it('should reject OUTBOX_RETRY_BASE_MS above OUTBOX_RETRY_MAX_MS, naming both variables', () => {
      const { error } = validate({ OUTBOX_RETRY_BASE_MS: '70000', OUTBOX_RETRY_MAX_MS: '60000' });

      expect(error?.message).toContain('OUTBOX_RETRY_BASE_MS (70000) must not exceed OUTBOX_RETRY_MAX_MS (60000)');
    });

    it('should accept the two equal', () => {
      expect(validate({ OUTBOX_RETRY_BASE_MS: '60000', OUTBOX_RETRY_MAX_MS: '60000' }).error).toBeUndefined();
    });

    it('should reject an idle-in-transaction limit the relay can outlast, with the arithmetic in the message', () => {
      // 3000 + (2 + 1) * 5000 = 18000: a limit of exactly 18000 is not enough, the pass can use all of it.
      const { error } = validate({ DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '18000' });

      expect(error?.message).toContain('DB_IDLE_IN_TRANSACTION_TIMEOUT_MS (18000) must exceed');
      expect(error?.message).toContain('(18000), the longest a relay pass can hold its transaction');
    });

    it('should accept a limit one millisecond above the longest pass', () => {
      expect(validate({ DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '18001' }).error).toBeUndefined();
    });

    it('should follow the other three variables: more retries or a longer request timeout raise the floor', () => {
      // 3000 + (5 + 1) * 5000 = 33000, so the same 30000 that was fine with the default retries is now too low.
      expect(validate({ KAFKA_PRODUCER_RETRIES: '5', DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '30000' }).error?.message).toContain('(33000)');
      expect(validate({ KAFKA_PRODUCER_RETRIES: '5', DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '33001' }).error).toBeUndefined();
      expect(validate({ KAFKA_REQUEST_TIMEOUT_MS: '9000', DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: '30000' }).error?.message).toContain('(30000)');
    });

    it('should accept the shipped defaults, which satisfy both rules', () => {
      expect(validate({}).error).toBeUndefined();
    });
  });
});

describe('workers env: FX rate refresh', () => {
  it('should default the cron, provider url, timeout and stale threshold', () => {
    expect(validate({}).value).toMatchObject({
      FX_RATE_REFRESH_CRON: '0 * * * *',
      FX_PROVIDER_URL: 'https://open.er-api.com/v6/latest/USD',
      FX_PROVIDER_TIMEOUT_MS: 10000,
      FX_STALE_AFTER_HOURS: 24,
    });
  });

  it('should accept a valid cron, a compatible provider url, and whole-hour thresholds', () => {
    expect(validate({ FX_RATE_REFRESH_CRON: '*/30 * * * *', FX_PROVIDER_URL: 'https://rates.example.com/v1/usd', FX_STALE_AFTER_HOURS: '48', FX_PROVIDER_TIMEOUT_MS: '1000' }).error).toBeUndefined();
  });

  it.each([
    ['FX_RATE_REFRESH_CRON', 'not a cron'],
    ['FX_RATE_REFRESH_CRON', '61 * * * *'],
    ['FX_PROVIDER_URL', 'not a url'],
    ['FX_PROVIDER_TIMEOUT_MS', '999'],
    ['FX_STALE_AFTER_HOURS', '0'],
    ['FX_STALE_AFTER_HOURS', '1.5'],
  ])('should reject %s=%s', (name, value) => {
    expect(validate({ [name]: value }).error?.details.map((d) => d.path[0])).toContain(name);
  });

  it('should name FX_RATE_REFRESH_CRON in the message for a bad cron', () => {
    expect(validate({ FX_RATE_REFRESH_CRON: 'nope' }).error?.message).toContain('FX_RATE_REFRESH_CRON');
  });
});

describe('workers env: FX refresh bounds', () => {
  const rejects = (overrides: Record<string, string>, name: string): void => {
    expect(validate(overrides).error?.details.map((d) => d.path[0])).toContain(name);
  };

  it('should default the move factor to 1.5 and the boot-time refresh to on', () => {
    expect(validate({}).value).toMatchObject({ FX_MAX_MOVE_FACTOR: 1.5, FX_RATE_REFRESH_ON_START: true });
  });

  it.each([['1'], ['0.5'], ['abc']])('should reject FX_MAX_MOVE_FACTOR=%s (must be a number above 1)', (value) => {
    rejects({ FX_MAX_MOVE_FACTOR: value }, 'FX_MAX_MOVE_FACTOR');
  });

  it('should accept a move factor above 1 and the boot-time refresh switched off', () => {
    expect(validate({ FX_MAX_MOVE_FACTOR: '2', FX_RATE_REFRESH_ON_START: 'false' }).value).toMatchObject({ FX_MAX_MOVE_FACTOR: 2, FX_RATE_REFRESH_ON_START: false });
  });

  it.each([['999'], ['60001']])('should reject FX_PROVIDER_TIMEOUT_MS=%s outside 1000..60000', (value) => {
    rejects({ FX_PROVIDER_TIMEOUT_MS: value }, 'FX_PROVIDER_TIMEOUT_MS');
  });

  it.each([['1000'], ['60000']])('should accept FX_PROVIDER_TIMEOUT_MS=%s', (value) => {
    expect(validate({ FX_PROVIDER_TIMEOUT_MS: value }).error).toBeUndefined();
  });

  it('should reject a plain-http provider URL in production, and accept https', () => {
    rejects({ NODE_ENV: 'production', FX_PROVIDER_URL: 'http://rates.example.com/v1' }, 'FX_PROVIDER_URL');
    rejects({ NODE_ENV: 'production', FX_PROVIDER_URL: 'http://localhost:4010/usd' }, 'FX_PROVIDER_URL');
    expect(validate({ NODE_ENV: 'production', FX_PROVIDER_URL: 'https://rates.example.com/v1' }).error).toBeUndefined();
  });

  it.each([['development'], ['test']])('should accept a localhost http stub in %s but not another http host', (env) => {
    expect(validate({ NODE_ENV: env, FX_PROVIDER_URL: 'http://localhost:4010/usd' }).error).toBeUndefined();
    expect(validate({ NODE_ENV: env, FX_PROVIDER_URL: 'http://127.0.0.1:4010/usd' }).error).toBeUndefined();
    rejects({ NODE_ENV: env, FX_PROVIDER_URL: 'http://rates.example.com/v1' }, 'FX_PROVIDER_URL');
  });

  it('should reject a cron that fires more often than once a minute, and accept every minute', () => {
    rejects({ FX_RATE_REFRESH_CRON: '* * * * * *' }, 'FX_RATE_REFRESH_CRON');
    rejects({ FX_RATE_REFRESH_CRON: '*/30 * * * * *' }, 'FX_RATE_REFRESH_CRON');
    expect(validate({ FX_RATE_REFRESH_CRON: '* * * * *' }).error).toBeUndefined();
    expect(validate({ FX_RATE_REFRESH_CRON: '0 */6 * * *' }).error).toBeUndefined();
  });
});
