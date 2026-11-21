import { v7 } from 'uuid';

/** Time-ordered UUID (RFC 9562 v7). Used for every primary key, event id and correlation id. */
export function uuidv7(): string {
  return v7();
}
