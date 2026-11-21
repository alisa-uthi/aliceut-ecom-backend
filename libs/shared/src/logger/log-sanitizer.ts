/**
 * Project-wide masking list (observability.md 2). Lowercase, no separators: keys are normalised
 * with normalizeKey(), so `tax_id`, `taxId` and `TAX-ID` all match `taxid`.
 */
export const DEFAULT_SENSITIVE_KEYS: readonly string[] = [
  'password', 'newpassword', 'currentpassword', 'passwordhash',
  'token', 'accesstoken', 'refreshtoken', 'idtoken',
  'verificationtoken', 'resettoken',
  'secret', 'apikey', 'privatekey', 'clientsecret',
  'authorization', 'cookie', 'ssn', 'cardnumber', 'cvv',
  'taxid',
];

/** An override may not drop these: removing one is a security regression, not configuration. */
export const REQUIRED_SENSITIVE_KEYS: readonly string[] = [
  'password', 'token', 'authorization', 'cookie', 'taxid', 'secret', 'refreshtoken',
];

export const DEFAULT_MAX_BODY_BYTES = 4096;
export const REDACTED = '[Redacted]';

export function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

/** Parses LOG_SENSITIVE_KEYS; falls back to the default list when unset or blank. */
export function parseSensitiveKeys(raw: string | undefined): Set<string> {
  if (raw === undefined || raw.trim() === '') {
    return new Set(DEFAULT_SENSITIVE_KEYS);
  }
  const keys = new Set(
    raw
      .split(',')
      .map((k) => normalizeKey(k.trim()))
      .filter((k) => k.length > 0),
  );
  const missing = REQUIRED_SENSITIVE_KEYS.filter((k) => !keys.has(k));
  if (missing.length > 0) {
    throw new Error(`LOG_SENSITIVE_KEYS must keep the mandatory keys; missing: ${missing.join(', ')}`);
  }
  return keys;
}

export type Sanitizer = (body: unknown) => unknown;

/**
 * Returns a sanitize function bound to a key set and size limit. Recursive at any depth, and
 * bodies over `maxBodyLogBytes` collapse to `{ _truncated, _bytes }`.
 */
export function buildSanitizer(sensitiveKeys: ReadonlySet<string>, maxBodyLogBytes: number): Sanitizer {
  return function sanitize(body: unknown): unknown {
    if (body === undefined || body === null || body === '') {
      return undefined;
    }
    const serialized = JSON.stringify(body);
    if (serialized === undefined) {
      return undefined;
    }
    if (serialized.length > maxBodyLogBytes) {
      return { _truncated: true, _bytes: serialized.length };
    }
    return JSON.parse(serialized, (key: string, value: unknown) => {
      if (key !== '' && sensitiveKeys.has(normalizeKey(key))) {
        return REDACTED;
      }
      return value;
    }) as unknown;
  };
}
