import { normalizeKey, REDACTED } from './log-sanitizer';

/** Query parameters that carry one-time credentials even though their names are not in the key list. */
const EXTRA_SENSITIVE_QUERY_KEYS: readonly string[] = ['code', 'state', 'signature', 'sig', 'otp'];

function decodeName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * Masks the values of sensitive query parameters in a request URL (OAuth `code`, `token`, ...).
 * The OAuth authorization code and reset tokens travel in query strings, and URLs reach the log.
 */
export function maskUrl(url: string | undefined, sensitiveKeys: ReadonlySet<string>): string | undefined {
  if (url === undefined) {
    return undefined;
  }
  const at = url.indexOf('?');
  if (at === -1) {
    return url;
  }
  const masked = url
    .slice(at + 1)
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq === -1) {
        return pair;
      }
      const name = normalizeKey(decodeName(pair.slice(0, eq)));
      const sensitive = sensitiveKeys.has(name) || EXTRA_SENSITIVE_QUERY_KEYS.includes(name);
      return sensitive ? `${pair.slice(0, eq)}=${REDACTED}` : pair;
    })
    .join('&');
  return `${url.slice(0, at)}?${masked}`;
}
