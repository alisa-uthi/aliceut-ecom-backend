import { backoffDelayMs, shouldDeferForBackoff } from './retry-backoff';

describe('backoffDelayMs', () => {
  it('should not wait before the first attempt', () => {
    expect(backoffDelayMs(0, 500, 60_000)).toBe(0);
  });

  it('should double from the base on each failure', () => {
    expect([1, 2, 3, 4].map((n) => backoffDelayMs(n, 500, 60_000))).toEqual([500, 1000, 2000, 4000]);
  });

  it('should cap at the maximum', () => {
    expect(backoffDelayMs(20, 500, 60_000)).toBe(60_000);
  });

  it('should stay finite for an absurd attempt count', () => {
    expect(backoffDelayMs(100_000, 500, 60_000)).toBe(60_000);
  });
});

describe('shouldDeferForBackoff', () => {
  const base = 500;
  const max = 60_000;

  it('should never defer a row that has not failed yet, whatever idle_ms says (clock skew)', () => {
    expect(shouldDeferForBackoff({ attempt_count: 0, idle_ms: -10_000 }, base, max)).toBe(false);
    expect(shouldDeferForBackoff({ attempt_count: 0, idle_ms: 0 }, base, max)).toBe(false);
  });

  it('should defer a retry row until its backoff has elapsed', () => {
    expect(shouldDeferForBackoff({ attempt_count: 2, idle_ms: 999 }, base, max)).toBe(true);
    expect(shouldDeferForBackoff({ attempt_count: 2, idle_ms: 1000 }, base, max)).toBe(false);
  });

  it('should defer a retry row with a negative idle_ms rather than publish it early', () => {
    expect(shouldDeferForBackoff({ attempt_count: 1, idle_ms: -5 }, base, max)).toBe(true);
  });
});
