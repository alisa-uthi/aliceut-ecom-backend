import { buildApiTestEnv } from '../../../../tools/test-env';

import { API_ENV_VALIDATION_OPTIONS, apiEnvSchema } from './env.validation';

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
