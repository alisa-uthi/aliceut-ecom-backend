export const REFRESH_COOKIE_NAME = 'refreshToken';
/** The whole auth namespace, including the global prefix and the version segment (auth-jwt-design 1.3). */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

export interface RefreshCookieOptions {
  httpOnly: true;
  secure: true;
  sameSite: 'strict';
  path: string;
  maxAge: number;
}

/** `maxAge` is milliseconds in Express; the Set-Cookie header carries Max-Age in seconds. */
export function refreshCookieOptions(ttlSeconds: number): RefreshCookieOptions {
  return { httpOnly: true, secure: true, sameSite: 'strict', path: REFRESH_COOKIE_PATH, maxAge: ttlSeconds * 1000 };
}

/** Options that clear the cookie: same attributes (path included) or the browser keeps the old one. */
export const clearRefreshCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: 'strict',
  path: REFRESH_COOKIE_PATH,
} as const;

/** Reads one cookie from a raw Cookie header. No cookie-parser dependency: this is the only cookie the API reads. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) {
    return undefined;
  }
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      const raw = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * The OAuth state cookie: HttpOnly, SameSite=Lax (the provider's redirect back is a cross-site top-level GET, which Strict would
 * not carry), scoped to the callback path taken from the configured callback URL, and to the state TTL. Secure (with the
 * `__Secure-` name prefix, applied by the caller) in production; only development and test may drop it, so local Safari works.
 */
export interface OAuthStateCookieOptions {
  httpOnly: true;
  secure: boolean;
  sameSite: 'lax';
  path: string;
  maxAge: number;
}
export function oauthStateCookieOptions(path: string, maxAgeSeconds: number, secure: boolean): OAuthStateCookieOptions {
  return { httpOnly: true, secure, sameSite: 'lax', path, maxAge: maxAgeSeconds * 1000 };
}
export const clearOauthStateCookieOptions = (path: string, secure: boolean): Omit<OAuthStateCookieOptions, 'maxAge'> => ({ httpOnly: true, secure, sameSite: 'lax', path });
