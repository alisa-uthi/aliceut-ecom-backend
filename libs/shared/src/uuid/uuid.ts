/**
 * The single place the project's UUID version is chosen. Adopting a newer version means changing
 * this file only: every caller imports `uuidv7` / `isUuid` from the shared barrel.
 */
import { v7 } from 'uuid';

/** Any RFC 9562 UUID version (1-8) with the RFC variant. The nil and max UUIDs are not ids. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Time-ordered UUID (RFC 9562 v7). Used for every primary key, event id and correlation id. */
export function uuidv7(): string {
  return v7();
}

/** True for a well-formed UUID of any version. Columns typed UUID accept every version. */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}
