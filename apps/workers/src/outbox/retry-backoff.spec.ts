import { backoffDelayMs } from './retry-backoff';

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
