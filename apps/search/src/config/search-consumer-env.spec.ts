import { SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS, searchConsumerEnvSchema } from './env.validation';
import { buildSearchConsumerTestEnv } from '../../../../tools/test-env';

function validate(overrides: Record<string, string> = {}) {
  return searchConsumerEnvSchema('aliceut-search-test').validate(buildSearchConsumerTestEnv(overrides), SEARCH_CONSUMER_ENV_VALIDATION_OPTIONS);
}

describe('search consumer environment', () => {
  it('should default the retry and session settings', () => {
    const { error, value } = validate();
    expect(error).toBeUndefined();
    expect(value).toMatchObject({
      SEARCH_CONSUMER_RETRY_BASE_MS: 200,
      SEARCH_CONSUMER_RETRY_MAX_MS: 5000,
      SEARCH_CONSUMER_RETRY_WINDOW_MS: 600000,
      SEARCH_CONSUMER_SESSION_TIMEOUT_MS: 30000,
    });
  });

  it('should reject a retry base above the retry cap', () => {
    const { error } = validate({ SEARCH_CONSUMER_RETRY_BASE_MS: '9000', SEARCH_CONSUMER_RETRY_MAX_MS: '5000' });
    expect(error?.message).toContain('SEARCH_CONSUMER_RETRY_BASE_MS (9000) must not exceed SEARCH_CONSUMER_RETRY_MAX_MS (5000)');
  });

  it('should accept a retry base equal to the retry cap', () => {
    const { error } = validate({ SEARCH_CONSUMER_RETRY_BASE_MS: '5000', SEARCH_CONSUMER_RETRY_MAX_MS: '5000' });
    expect(error).toBeUndefined();
  });

  it('should reject a retry cap that could outlast the session timeout between heartbeats', () => {
    const { error } = validate({ SEARCH_CONSUMER_RETRY_MAX_MS: '20000', SEARCH_CONSUMER_SESSION_TIMEOUT_MS: '30000' });
    expect(error?.message).toContain('must be at least 3 x SEARCH_CONSUMER_RETRY_MAX_MS (20000)');
  });

  it('should accept a session timeout of exactly three retry caps', () => {
    const { error } = validate({ SEARCH_CONSUMER_RETRY_MAX_MS: '5000', SEARCH_CONSUMER_SESSION_TIMEOUT_MS: '15000' });
    expect(error).toBeUndefined();
  });
});
