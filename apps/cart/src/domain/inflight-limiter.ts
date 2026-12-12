/**
 * Caps how many mutations of ONE buyer are in flight (running or waiting for that buyer's lock) in this process, so a single
 * buyer cannot pin the connection pool by queueing requests behind the per-buyer lock. Pure and synchronous: `tryAcquire`
 * returns a release function, or null when the buyer is at the cap.
 */
export class InflightLimiter {
  private readonly counts = new Map<string, number>();

  constructor(private readonly max: number) {}

  tryAcquire(key: string): (() => void) | null {
    const current = this.counts.get(key) ?? 0;
    if (current >= this.max) {
      return null;
    }
    this.counts.set(key, current + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const left = (this.counts.get(key) ?? 1) - 1;
      if (left <= 0) {
        this.counts.delete(key);
      } else {
        this.counts.set(key, left);
      }
    };
  }

  /** Buyers with something in flight; zero when idle (no per-buyer memory is kept). */
  size(): number {
    return this.counts.size;
  }
}
