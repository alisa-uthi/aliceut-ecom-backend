import { InvalidCursorError } from '../errors/shared-errors';

/**
 * Keyset cursor (api-conventions "Pagination"): base64url of a JSON object carrying the sort
 * tuple `(<sort column>, id)`. Opaque to clients; a malformed cursor is a 400, never page one.
 *
 * Values are strings (timestamps as ISO 8601, amounts as decimal strings, ids as UUIDs) so a
 * cursor can never smuggle a JS number into money comparisons.
 */
export type CursorValues = Readonly<Record<string, string>>;

const SCOPE_KEY = '_s';
const MAX_CURSOR_LENGTH = 1024;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export interface DecodedCursor {
  values: CursorValues;
}

/**
 * `scope` is any stable string describing the sort and filter set (for example `placedAt:desc`).
 * It is embedded so a cursor presented under a different sort or filter is rejected (400).
 */
export function encodeCursor(values: CursorValues, scope?: string): string {
  if (typeof values['id'] !== 'string' || values['id'].length === 0) {
    throw new TypeError('A cursor must carry the row id as tiebreaker.');
  }
  if (SCOPE_KEY in values) {
    throw new TypeError(`Cursor key "${SCOPE_KEY}" is reserved.`);
  }
  const body: Record<string, string> = { ...values };
  if (scope !== undefined) {
    body[SCOPE_KEY] = scope;
  }
  return Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string, scope?: string): DecodedCursor {
  if (raw.length === 0 || raw.length > MAX_CURSOR_LENGTH || !BASE64URL.test(raw)) {
    throw new InvalidCursorError({ reason: 'not base64url' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError({ reason: 'not json' });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InvalidCursorError({ reason: 'not an object' });
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  const values: Record<string, string> = {};
  let cursorScope: string | undefined;
  for (const [key, value] of entries) {
    if (typeof value !== 'string') {
      throw new InvalidCursorError({ reason: 'non-string value', key });
    }
    if (key === SCOPE_KEY) {
      cursorScope = value;
    } else {
      values[key] = value;
    }
  }
  if (!values['id']) {
    throw new InvalidCursorError({ reason: 'missing id' });
  }
  if (cursorScope !== scope) {
    throw new InvalidCursorError({ reason: 'scope mismatch' });
  }
  return { values };
}
