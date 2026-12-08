import { FX_REFRESH_REQUIRED_VARS, fxRefreshEnvSchema } from './fx-refresh.env';
import { PRICING_ENV_VALIDATION_OPTIONS } from '../../config/env.validation';


const BASE_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://aliceut:test@localhost:5432/aliceut_test',
};

const validate = (overrides: Record<string, string>) =>
  fxRefreshEnvSchema.validate({ ...BASE_ENV, ...overrides }, PRICING_ENV_VALIDATION_OPTIONS);

describe('fx-refresh env: its own keys only', () => {
  it('should validate with only the database url and NODE_ENV, and default the port and service name', () => {
    const { error, value } = validate({});

    expect(error).toBeUndefined();
    expect(value).toMatchObject({ PORT_PRICING_FX_REFRESH: 3002, SERVICE_NAME: 'aliceut-pricing-fx-refresh', METRICS_PATH: '/metrics' });
  });

  it('should default the pool to 4 and reject a pool below 2', () => {
    expect(validate({}).value).toMatchObject({ DB_POOL_SIZE: 4 });
    expect(validate({ DB_POOL_SIZE: '1' }).error?.details.map((d) => d.path[0])).toContain('DB_POOL_SIZE');
    expect(validate({ DB_POOL_SIZE: '2' }).error).toBeUndefined();
  });

  it.each(FX_REFRESH_REQUIRED_VARS)('should fail validation when %s is missing', (name) => {
    const env: Record<string, string> = { ...BASE_ENV };
    delete env[name];

    const { error } = fxRefreshEnvSchema.validate(env, PRICING_ENV_VALIDATION_OPTIONS);

    expect(error?.details.map((d) => d.path[0])).toContain(name);
  });
});

describe('fx-refresh env: FX rate refresh', () => {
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

describe('fx-refresh env: FX refresh bounds', () => {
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
