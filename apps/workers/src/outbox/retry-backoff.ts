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
