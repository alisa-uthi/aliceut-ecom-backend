import { StreamableFile } from '@nestjs/common';

/**
 * Project-wide masking list (observability.md 2). Lowercase, no separators: keys are normalised
 * with normalizeKey(), so `tax_id`, `taxId` and `TAX-ID` all match `taxid`.
 */
export const DEFAULT_SENSITIVE_KEYS: readonly string[] = [
  'password', 'newpassword', 'currentpassword', 'passwordhash',
  'token', 'accesstoken', 'refreshtoken', 'idtoken',
  'verificationtoken', 'resettoken', 'code', 'codeverifier', 'codechallenge',
  'secret', 'apikey', 'privatekey', 'clientsecret',
  'authorization', 'cookie', 'ssn', 'cardnumber', 'cvv',
  'taxid',
  // Saved delivery addresses (identity.address, PII) and the presigned logo URL (a bearer credential until it expires).
  'label', 'recipientname', 'addressline1', 'addressline2', 'city', 'stateregion', 'postalcode', 'countrycode', 'phone', 'phonenumber',
  'businesslogourl', 'fullname', 'businessname', 'email',
  // Presigned URL query parameters (a SigV4 URL is a bearer credential until it expires).
  'xamzsignature', 'xamzcredential', 'xamzsecuritytoken',
];

/** An override may not drop these: removing one is a security regression, not configuration. */
export const REQUIRED_SENSITIVE_KEYS: readonly string[] = [
  'password', 'token', 'authorization', 'cookie', 'taxid', 'secret', 'refreshtoken', 'verificationtoken', 'code',
];

export const DEFAULT_MAX_BODY_BYTES = 4096;
/** Upper clamp for LOG_MAX_BODY_BYTES: a log line is not a place to store a payload. */
export const MAX_ALLOWED_BODY_BYTES = 64 * 1024;
export const MAX_SANITIZE_DEPTH = 12;
export const REDACTED = '[Redacted]';

const KEY_CACHE_LIMIT = 1000;
const keyCache = new Map<string, string>();

/** Lowercase and strip `_` and `-`. Memoised with a bounded cache: keys repeat on every body. */
export function normalizeKey(key: string): string {
  const hit = keyCache.get(key);
  if (hit !== undefined) {
    return hit;
  }
  const normalized = key.toLowerCase().replace(/[_-]/g, '');
  if (keyCache.size >= KEY_CACHE_LIMIT) {
    keyCache.clear();
  }
  keyCache.set(key, normalized);
  return normalized;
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

function binarySize(body: unknown): number | undefined {
  if (Buffer.isBuffer(body)) {
    return body.length;
  }
  if (body instanceof StreamableFile) {
    return 0;
  }
  return undefined;
}

/**
 * Returns a sanitize function bound to a key set and size limit. It never throws: a body that
 * cannot be serialised (cycle, BigInt, a Money whose toJSON throws) becomes `{ _unserializable }`,
 * because logging must never fail a response.
 *
 * Cheap checks (binary, oversized arrays) run before any stringify. Redaction happens inside the
 * JSON.stringify replacer, so the body is walked once. Nesting deeper than MAX_SANITIZE_DEPTH is
 * replaced by a marker.
 */
export function buildSanitizer(sensitiveKeys: ReadonlySet<string>, maxBodyLogBytes: number): Sanitizer {
  return function sanitize(body: unknown): unknown {
    if (body === undefined || body === null || body === '') {
      return undefined;
    }
    const binary = binarySize(body);
    if (binary !== undefined) {
      return { _omitted: 'binary', _bytes: binary };
    }
    // Every array element costs at least two bytes with its comma, so this bound is safe.
    if (Array.isArray(body) && body.length * 2 > maxBodyLogBytes) {
      return { _truncated: true, _items: body.length };
    }
    try {
      const depths = new WeakMap<object, number>();
      const serialized = JSON.stringify(body, function replacer(this: unknown, key: string, value: unknown): unknown {
        if (key !== '' && sensitiveKeys.has(normalizeKey(key))) {
          return REDACTED;
        }
        if (typeof value === 'object' && value !== null) {
          const parentDepth = typeof this === 'object' && this !== null ? (depths.get(this) ?? 0) : 0;
          const depth = parentDepth + 1;
          if (depth > MAX_SANITIZE_DEPTH) {
            return '[MaxDepth]';
          }
          depths.set(value, depth);
        }
        return value;
      });
      if (serialized === undefined) {
        return undefined;
      }
      const bytes = Buffer.byteLength(serialized, 'utf8');
      if (bytes > maxBodyLogBytes) {
        return { _truncated: true, _bytes: bytes };
      }
      return JSON.parse(serialized) as unknown;
    } catch {
      return { _unserializable: true };
    }
  };
}
