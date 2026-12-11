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
