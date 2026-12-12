import { buildOAuthConfig, buyerCallbackUrl } from './oauth-config';

const ORIGINS = ['http://localhost:4200', 'https://buyer.example.test'];
const base = {
  JWT_SECRET: 'j'.repeat(40),
  GOOGLE_CLIENT_ID: 'gid',
  GOOGLE_CLIENT_SECRET: 'gsecret',
  GOOGLE_CALLBACK_URL: 'https://api.example.test/api/v1/auth/google/callback',
  FACEBOOK_APP_ID: 'fid',
  FACEBOOK_APP_SECRET: 'fsecret',
  FACEBOOK_CALLBACK_URL: 'https://api.example.test/api/v1/auth/facebook/callback',
  BUYER_APP_URL: 'https://buyer.example.test',
  ALLOWED_ORIGINS: ORIGINS.join(','),
};
const getter = (values: Record<string, string | undefined>) => ({ get: <T>(key: string): T | undefined => values[key] as T | undefined });

describe('buyerCallbackUrl', () => {
  it.each([
    ['https://buyer.example.test', 'https://buyer.example.test/auth/callback'],
    ['https://buyer.example.test/', 'https://buyer.example.test/auth/callback'],
    ['http://localhost:4200', 'http://localhost:4200/auth/callback'],
  ])('should build the callback from %s', (url, expected) => {
    expect(buyerCallbackUrl(url, ORIGINS)).toBe(expected);
  });

  it.each([undefined, '', 'not a url', 'javascript:alert(1)', 'https://evil.example', 'https://user:pw@buyer.example.test', 'ftp://buyer.example.test'])('should refuse %j (OAuth then fails closed)', (url) => {
    expect(buyerCallbackUrl(url, ORIGINS)).toBeNull();
  });

  it('should refuse a buyer app origin that is not in ALLOWED_ORIGINS', () => {
    expect(buyerCallbackUrl('https://buyer.example.test', ['http://localhost:4200'])).toBeNull();
  });
});

describe('buildOAuthConfig', () => {
  it('should read every setting from the environment and derive a state key that is not the JWT secret', () => {
    const cfg = buildOAuthConfig(getter(base));

    expect(cfg.google).toEqual({ clientId: 'gid', clientSecret: 'gsecret', callbackUrl: base.GOOGLE_CALLBACK_URL });
    expect(cfg.facebook).toEqual({ clientId: 'fid', clientSecret: 'fsecret', callbackUrl: base.FACEBOOK_CALLBACK_URL });
    expect(cfg.buyerCallbackUrl).toBe('https://buyer.example.test/auth/callback');
    expect(cfg.callbackPaths).toEqual({ google: '/api/v1/auth/google/callback', facebook: '/api/v1/auth/facebook/callback' });
    expect(Buffer.from(cfg.stateKey).toString()).not.toContain('jjjj');
    expect(cfg.stateKey).toHaveLength(32);
  });

  it('should derive the state cookie path from each configured callback URL, never a constant', () => {
    const cfg = buildOAuthConfig(getter({ ...base, GOOGLE_CALLBACK_URL: 'https://api.example.test/custom/prefix/google/cb?x=1', FACEBOOK_CALLBACK_URL: undefined }));

    expect(cfg.callbackPaths).toEqual({ google: '/custom/prefix/google/cb', facebook: null });
  });

  it('should be null per provider when a setting is absent or the callback URL is not http(s), without throwing', () => {
    expect(buildOAuthConfig(getter({ ...base, GOOGLE_CLIENT_ID: undefined })).google).toBeNull();
    expect(buildOAuthConfig(getter({ ...base, FACEBOOK_CALLBACK_URL: 'javascript:1' })).facebook).toBeNull();
    expect(buildOAuthConfig(getter({ ...base, FACEBOOK_CALLBACK_URL: 'nope' })).facebook).toBeNull();
    expect(buildOAuthConfig(getter({ ...base, BUYER_APP_URL: undefined })).buyerCallbackUrl).toBeNull();
  });

  it('should refuse to build without a valid JWT secret rather than sign state with a weak key', () => {
    expect(() => buildOAuthConfig(getter({ ...base, JWT_SECRET: 'short' }))).toThrow();
  });
});
