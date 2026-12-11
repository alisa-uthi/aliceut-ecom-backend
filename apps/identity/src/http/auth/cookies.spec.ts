import { clearRefreshCookieOptions, readCookie, REFRESH_COOKIE_PATH, refreshCookieOptions } from './cookies';

describe('refresh cookie', () => {
  it('should be HttpOnly, Secure, SameSite=Strict on /api/v1/auth, with Max-Age in ms for Express', () => {
    expect(refreshCookieOptions(604800)).toEqual({ httpOnly: true, secure: true, sameSite: 'strict', path: '/api/v1/auth', maxAge: 604800000 });
    expect(REFRESH_COOKIE_PATH).toBe('/api/v1/auth');
  });

  it('should clear with the same path and flags', () => {
    expect(clearRefreshCookieOptions).toEqual({ httpOnly: true, secure: true, sameSite: 'strict', path: '/api/v1/auth' });
  });
});

describe('readCookie', () => {
  it('should find the named cookie among several', () => {
    expect(readCookie('a=1; refreshToken=abc; b=2', 'refreshToken')).toBe('abc');
  });

  it('should return undefined for a missing header or cookie, and not match a name suffix', () => {
    expect(readCookie(undefined, 'refreshToken')).toBeUndefined();
    expect(readCookie('a=1', 'refreshToken')).toBeUndefined();
    expect(readCookie('xrefreshToken=abc', 'refreshToken')).toBeUndefined();
  });

  it('should return undefined for an undecodable value instead of throwing', () => {
    expect(readCookie('refreshToken=%E0%A4%A', 'refreshToken')).toBeUndefined();
  });
});
