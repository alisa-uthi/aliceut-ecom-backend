/**
 * Wait before the next attempt of a row that has already failed `failedAttempts` times:
 * `base * 2^(n-1)`, capped. Zero failures means no wait. Pure, so the schedule is unit-tested.
 */
export function backoffDelayMs(failedAttempts: number, baseMs: number, maxMs: number): number {
  if (failedAttempts <= 0) {
    return 0;
  }
  // 2 ** 52 is already far past any cap; clamping the exponent keeps the product finite.
  const exponent = Math.min(failedAttempts - 1, 52);
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

/**
 * Whether a claimed row must wait out its retry backoff. Only a row that has already failed can
 * be held back: a new row (attempt_count 0) is never deferred, because its `updated_at` was
 * written by the app clock and `idle_ms` (DB now() minus that) goes negative under clock skew,
 * which would stall every new event for the length of the skew. A retry row's `updated_at` is
 * written by the database (RECORD_FAILURE_SQL), so its `idle_ms` is consistent.
 */
export function shouldDeferForBackoff(
  row: { attempt_count: number; idle_ms: number },
  baseMs: number,
  maxMs: number,
): boolean {
  return row.attempt_count > 0 && row.idle_ms < backoffDelayMs(row.attempt_count, baseMs, maxMs);
}
