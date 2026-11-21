import { InvalidCursorError } from '../errors/shared-errors';
import { isUuid } from '../uuid/uuid';

/**
 * Keyset cursor (api-conventions "Pagination"): base64url of a JSON object carrying the sort
 * tuple `(<sort column>, id)`. Opaque, not signed: a client can forge one, so a decoded cursor is
 * untrusted input and its shape is validated against a per-endpoint schema before it reaches a
 * query. A malformed cursor is a 400, never "first page".
 *
 * Values are strings (timestamps as ISO 8601, amounts as decimal strings, ids as UUIDs) so a
 * cursor can never smuggle a JS number into money comparisons.
 */
export type CursorValues = Readonly<Record<string, string>>;

/** One validator per cursor key; the `id` entry defaults to "is a UUID". */
export type CursorValidator = (value: string) => boolean;
export type CursorSchema = Readonly<Record<string, CursorValidator>>;

const SCOPE_KEY = '_s';
const MAX_CURSOR_LENGTH = 1024;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const ISO_UTC_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const isCursorUuid: CursorValidator = (value) => isUuid(value);

export const isCursorIsoDate: CursorValidator = (value) =>
  ISO_UTC_MILLIS.test(value) && !Number.isNaN(Date.parse(value));

export const isCursorDecimal: CursorValidator = (value) => /^-?\d{1,15}(\.\d{1,4})?$/.test(value);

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

/**
 * Decode and validate. `schema` names the exact keys the endpoint issues and a validator for each;
 * a cursor with a missing, extra or invalid key is rejected. Without a schema only the id must be
 * a UUID, which is the minimum an endpoint can rely on.
 */
export function decodeCursor(raw: string, scope?: string, schema?: CursorSchema): DecodedCursor {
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
  const values: Record<string, string> = {};
  let cursorScope: string | undefined;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      throw new InvalidCursorError({ reason: 'non-string value', key });
    }
    if (key === SCOPE_KEY) {
      cursorScope = value;
    } else {
      values[key] = value;
    }
  }
  if (cursorScope !== scope) {
    throw new InvalidCursorError({ reason: 'scope mismatch' });
  }
  validateShape(values, { id: isCursorUuid, ...schema });
  return { values };
}

function validateShape(values: Record<string, string>, schema: CursorSchema): void {
  const expected = Object.keys(schema);
  const actual = Object.keys(values);
  if (actual.length !== expected.length || actual.some((key) => !Object.hasOwn(schema, key))) {
    throw new InvalidCursorError({ reason: 'unexpected keys', actual });
  }
  for (const key of expected) {
    const validate = schema[key];
    const value = values[key];
    if (value === undefined || validate === undefined || !validate(value)) {
      throw new InvalidCursorError({ reason: 'invalid value', key });
    }
  }
}
