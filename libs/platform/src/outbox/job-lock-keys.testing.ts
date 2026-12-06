/**
 * Every advisory-lock key the other workers jobs use, copied from cleanup-jobs.md ("Lock keys" and
 * each job's Guard row), with Postgres's own `hashtext(key)` of each. Test support only.
 *
 * No code defines these keys yet: the scheduler that will lands later, and its boot assertion
 * (cleanup-jobs.md: "the scheduler registry asserts at boot that every job name is unique and that
 * the hashtext values are distinct") will own the list. Until then it is repeated here so the
 * relay's key cannot sit next to a colliding one unnoticed.
 *
 * The hashes are recorded rather than computed because `hashtext` is a Postgres function: copying
 * its implementation into TypeScript would test the copy. The database-backed spec
 * (outbox-relay.typeorm-store.integration.spec.ts) recomputes every one and fails if a value here has
 * drifted, so this table cannot rot silently. To add a key: `SELECT hashtext('<key>')`.
 */
export const JOB_LOCK_KEY_HASHES: Readonly<Record<string, number>> = {
  'cleanup-email-verification-tokens': -338575823,
  'cleanup-idempotency-keys': 147431087,
  'cleanup-old-stock-reservations': 665091615,
  'cleanup-orphaned-product-images': -1289511403,
  'cleanup-outbox-events': -377584378,
  'cleanup-password-reset-tokens': 38225346,
  'cleanup-processed-events': 381121520,
  'cleanup-read-notifications': 1086718107,
  'cleanup-refresh-sessions': -1870899700,
  'expire-stock-reservations': -2040534606,
  'lift-expired-suspensions': -1512023373,
  'send-listing-removal-digest': 1431445115,
  'refresh-fx-rates': -1717771757,
  'mock-delivery': 371924832,
  'auto-refund-suspended-sellers': 524501966,
  // Not a scheduled job: the products-index bootstrap at workers start-up (api-design/search.md).
  'bootstrap-search-index': 1342706108,
};

/** hashtext('outbox-relay'), computed by Postgres. */
export const OUTBOX_RELAY_LOCK_HASH = 1064177623;
