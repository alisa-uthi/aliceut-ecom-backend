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
