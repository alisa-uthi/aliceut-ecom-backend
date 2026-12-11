/**
 * DEV ONLY seed support (see tools/dev/seed/main.ts). Never import from a spec that is not the seed's own.
 *
 * Deterministic ids: every seeded row's primary key is a UUIDv5 of a stable string key under one
 * fixed namespace, so a rerun computes the same ids and `ON CONFLICT DO NOTHING` skips them.
 */
import { v5 } from 'uuid';

/** Fixed namespace for every seeded id. Changing it re-keys the whole seed. */
export const SEED_NAMESPACE = '6f1d2c3a-5eed-4215-8a15-000000215aaa';

export function seedId(key: string): string {
  if (key.trim() === '') {
    throw new TypeError('A seed id needs a non-empty key.');
  }
  return v5(key, SEED_NAMESPACE);
}

/** Correlation id stamped on every outbox row the seed writes, so they can be found and replayed together. */
export const SEED_CORRELATION_ID = seedId('correlation:seed-dev');
