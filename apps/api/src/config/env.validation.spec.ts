import { API_ENV_VALIDATION_OPTIONS, apiEnvSchema } from './env.validation';
import { buildApiTestEnv } from '../../../../tools/test-env';


const validate = (overrides: Record<string, string>) => apiEnvSchema.validate(buildApiTestEnv(overrides), API_ENV_VALIDATION_OPTIONS);

describe('api env: health settings', () => {
  it('should default the health cache to 2000 ms and accept 0 to disable it', () => {
    expect(validate({}).value).toMatchObject({ HEALTH_CACHE_MS: 2000 });
    expect(validate({ HEALTH_CACHE_MS: '0' }).error).toBeUndefined();
    expect(validate({ HEALTH_CACHE_MS: '-5' }).error).toBeDefined();
  });

  it('should reject a probe timeout above the total timeout (C5f cross-field rule)', () => {
    const { error } = validate({ HEALTH_PROBE_TIMEOUT_MS: '6000', HEALTH_TOTAL_TIMEOUT_MS: '5000' });

    expect(error?.details.map((d) => d.path[0])).toContain('HEALTH_TOTAL_TIMEOUT_MS');
  });

  it('should accept a probe timeout equal to or below the total timeout', () => {
    expect(validate({ HEALTH_PROBE_TIMEOUT_MS: '5000', HEALTH_TOTAL_TIMEOUT_MS: '5000' }).error).toBeUndefined();
    expect(validate({ HEALTH_PROBE_TIMEOUT_MS: '500', HEALTH_TOTAL_TIMEOUT_MS: '5000' }).error).toBeUndefined();
  });
});

describe('api env: MinIO public endpoint', () => {
  it('should default outside production and accept http(s) origins', () => {
    expect(validate({}).value).toMatchObject({ MINIO_PUBLIC_ENDPOINT: 'http://localhost:9000', MINIO_REGION: 'us-east-1', LOGO_URL_TTL_SECONDS: 604800 });
    expect(validate({ MINIO_PUBLIC_ENDPOINT: 'https://files.example.test' }).error).toBeUndefined();
  });

  it.each(['ftp://files.example.test', 'https://user:pw@files.example.test', 'https://files.example.test/?x=1', 'https://files.example.test/#f', 'nope'])(
    'should reject %s',
    (value) => {
      expect(validate({ MINIO_PUBLIC_ENDPOINT: value }).error).toBeDefined();
    },
  );

  it('should require an https endpoint in production with no default', () => {
    expect(validate({ NODE_ENV: 'production', MINIO_PUBLIC_ENDPOINT: 'http://files.example.test' }).error).toBeDefined();
    expect(validate({ NODE_ENV: 'production', MINIO_PUBLIC_ENDPOINT: 'https://files.example.test' }).error?.details.map((d) => d.path[0]) ?? []).not.toContain('MINIO_PUBLIC_ENDPOINT');
    expect(validate({ NODE_ENV: 'production' }).error?.details.map((d) => d.path[0])).toContain('MINIO_PUBLIC_ENDPOINT');
  });
});

describe('api env: OAuth providers', () => {
  it('should accept the compose placeholders outside production and default the callback URLs', () => {
    const result = validate({ GOOGLE_CLIENT_ID: 'change-me', FACEBOOK_APP_SECRET: 'change-me' });

    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({
      GOOGLE_CALLBACK_URL: 'http://localhost:3000/api/v1/auth/google/callback',
      FACEBOOK_CALLBACK_URL: 'http://localhost:3000/api/v1/auth/facebook/callback',
    });
  });

  it.each(['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'])('should refuse a production placeholder for %s', (name) => {
    expect(validate({ NODE_ENV: 'production', [name]: 'change-me' }).error?.details.map((d) => d.path[0])).toContain(name);
  });

  it('should require https callback URLs in production and refuse a non-http scheme anywhere', () => {
    const prod = { NODE_ENV: 'production', MINIO_PUBLIC_ENDPOINT: 'https://files.example.test', BUYER_APP_URL: 'https://buyer.example.test', ALLOWED_ORIGINS: 'https://buyer.example.test', GOOGLE_CLIENT_ID: 'real-google-id', GOOGLE_CLIENT_SECRET: 'real-google-secret', FACEBOOK_APP_ID: 'real-fb-id', FACEBOOK_APP_SECRET: 'real-fb-secret' };

    expect(validate({ ...prod, GOOGLE_CALLBACK_URL: 'http://api.example.test/cb', FACEBOOK_CALLBACK_URL: 'https://api.example.test/cb' }).error?.details.map((d) => d.path[0])).toEqual(['GOOGLE_CALLBACK_URL']);
    expect(validate({ ...prod, GOOGLE_CALLBACK_URL: 'https://api.example.test/g', FACEBOOK_CALLBACK_URL: 'https://api.example.test/f' }).error).toBeUndefined();
    expect(validate({ GOOGLE_CALLBACK_URL: 'javascript:alert(1)' }).error?.details.map((d) => d.path[0])).toContain('GOOGLE_CALLBACK_URL');
    expect(validate({ NODE_ENV: 'production', MINIO_PUBLIC_ENDPOINT: 'https://files.example.test', BUYER_APP_URL: 'https://buyer.example.test', ALLOWED_ORIGINS: 'https://buyer.example.test' }).error?.details.map((d) => d.path[0])).toContain('GOOGLE_CALLBACK_URL');
  });
});

describe('api env: production origins and the registration lane', () => {
  const prod = {
    NODE_ENV: 'production',
    MINIO_PUBLIC_ENDPOINT: 'https://files.example.test',
    GOOGLE_CLIENT_ID: 'real-google-id',
    GOOGLE_CLIENT_SECRET: 'real-google-secret',
    FACEBOOK_APP_ID: 'real-fb-id',
    FACEBOOK_APP_SECRET: 'real-fb-secret',
    GOOGLE_CALLBACK_URL: 'https://api.example.test/api/v1/auth/google/callback',
    FACEBOOK_CALLBACK_URL: 'https://api.example.test/api/v1/auth/facebook/callback',
    BUYER_APP_URL: 'https://buyer.example.test',
    ALLOWED_ORIGINS: 'https://buyer.example.test,https://seller.example.test',
  };
  const messages = (over: Record<string, string>): string[] => (validate({ ...prod, ...over }).error?.details.map((d) => d.message) ?? []);

  it('should accept a coherent production configuration', () => {
    expect(validate(prod).error).toBeUndefined();
  });

  it('should refuse an http BUYER_APP_URL in production', () => {
    expect(messages({ BUYER_APP_URL: 'http://buyer.example.test', ALLOWED_ORIGINS: 'http://buyer.example.test' }).join()).toContain('BUYER_APP_URL must be an https URL');
  });

  it('should refuse a BUYER_APP_URL whose origin is not in ALLOWED_ORIGINS in production', () => {
    expect(messages({ ALLOWED_ORIGINS: 'https://seller.example.test' }).join()).toContain('must be listed in ALLOWED_ORIGINS');
  });

  it.each(['http://localhost:4200', 'https://localhost', 'http://127.0.0.1:4200', 'http://[::1]:4200', 'http://0.0.0.0:4200'])('should refuse the local origin %s in production ALLOWED_ORIGINS', (origin) => {
    expect(messages({ ALLOWED_ORIGINS: `https://buyer.example.test,${origin}` }).join()).toContain('must not list a localhost origin');
  });

  it('should require ALLOWED_ORIGINS and BUYER_APP_URL explicitly in production (no localhost default)', () => {
    const rest: Record<string, string> = { ...prod };
    delete rest['ALLOWED_ORIGINS'];
    delete rest['BUYER_APP_URL'];
    const names = (validate(rest).error?.details.map((d) => d.path[0]) ?? []).join();

    expect(names).toContain('ALLOWED_ORIGINS');
    expect(names).toContain('BUYER_APP_URL');
  });

  it('should not apply the production cross-check in development or test', () => {
    expect(validate({ BUYER_APP_URL: 'http://localhost:4200', ALLOWED_ORIGINS: 'http://localhost:4200' }).error).toBeUndefined();
    expect(validate({ NODE_ENV: 'development', BUYER_APP_URL: 'http://localhost:4200', ALLOWED_ORIGINS: 'http://localhost:4200' }).error).toBeUndefined();
  });

  it('should default the registration lane to 1 hash, a queue of 8, 120 global per minute, and 50 in-flight provider calls', () => {
    expect(validate({}).value).toMatchObject({ AUTH_REGISTER_HASH_CONCURRENCY: 1, AUTH_REGISTER_HASH_QUEUE_LIMIT: 8, AUTH_REGISTER_GLOBAL_PER_MINUTE: 120, OAUTH_MAX_INFLIGHT: 50, CART_USER_MAX_INFLIGHT: 3, CART_LOCK_TIMEOUT_MS: 2000, AUTH_RECOVERY_HASH_CONCURRENCY: 1, AUTH_RECOVERY_HASH_QUEUE_LIMIT: 8, AUTH_FORGOT_GLOBAL_PER_MINUTE: 300, AUTH_FORGOT_MIN_RESPONSE_MS: 250 });
  });

  it.each([['AUTH_REGISTER_HASH_CONCURRENCY', '0'], ['AUTH_REGISTER_HASH_CONCURRENCY', '9'], ['AUTH_REGISTER_HASH_QUEUE_LIMIT', '-1'], ['OAUTH_MAX_INFLIGHT', '0'], ['CART_USER_MAX_INFLIGHT', '0'], ['CART_USER_MAX_INFLIGHT', '21'], ['CART_LOCK_TIMEOUT_MS', '99'], ['CART_LOCK_TIMEOUT_MS', '30001'], ['AUTH_FORGOT_GLOBAL_PER_MINUTE', '0'], ['AUTH_RECOVERY_HASH_CONCURRENCY', '0'], ['AUTH_RECOVERY_HASH_QUEUE_LIMIT', '-1'], ['AUTH_FORGOT_MIN_RESPONSE_MS', '-1'], ['AUTH_FORGOT_MIN_RESPONSE_MS', '5001']])('should refuse %s=%s', (name, value) => {
    expect(validate({ [name]: value }).error?.details.map((d) => d.path[0])).toContain(name);
  });
});
