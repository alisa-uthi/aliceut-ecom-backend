import { OnceEvery } from './once-every';

describe('OnceEvery', () => {
  it('should allow a key once per window and again after it', () => {
    let now = 1000;
    const limiter = new OnceEvery(60_000, () => now);

    expect(limiter.shouldRun('a')).toBe(true);
    now += 59_999;
    expect(limiter.shouldRun('a')).toBe(false);
    now += 1;
    expect(limiter.shouldRun('a')).toBe(true);
  });

  it('should track keys independently', () => {
    const limiter = new OnceEvery(60_000, () => 0);

    expect(limiter.shouldRun('a')).toBe(true);
    expect(limiter.shouldRun('b')).toBe(true);
    expect(limiter.shouldRun('a')).toBe(false);
  });

  it('should stay bounded under a stream of distinct keys', () => {
    const limiter = new OnceEvery(60_000, () => 0);

    for (let i = 0; i < 1000; i += 1) {
      limiter.shouldRun(`k${i}`);
    }

    // Cleared at the cap, so an old key is allowed again rather than the map growing forever.
    expect(limiter.shouldRun('k0')).toBe(true);
  });
});
