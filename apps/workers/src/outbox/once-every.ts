const MAX_KEYS = 200;

/**
 * Rate limiter keyed by string: `shouldRun(key)` is true at most once per `windowMs` per key.
 * Bounded (cleared at MAX_KEYS) so a stream of distinct error texts cannot grow it without limit.
 */
export class OnceEvery {
  private readonly last = new Map<string, number>();

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  shouldRun(key: string): boolean {
    const now = this.now();
    const previous = this.last.get(key);
    if (previous !== undefined && now - previous < this.windowMs) {
      return false;
    }
    if (this.last.size >= MAX_KEYS) {
      this.last.clear();
    }
    this.last.set(key, now);
    return true;
  }
}
