/**
 * Wraps an async read so concurrent callers share ONE in-flight call and a finished value is reused
 * for `ttlMs` (0 disables reuse but keeps the single-flight). A rejection is never cached: the next
 * caller retries, and every caller that joined the failed call sees its error.
 *
 * Used for the outbox backlog, so the health probe and the Prometheus gauges read one value and a
 * scrape never triggers its own query against the outbox table.
 */
export function memoizeAsync<T>(read: () => Promise<T>, ttlMs: number, now: () => number = Date.now): () => Promise<T> {
  let inFlight: Promise<T> | undefined;
  let cached: { value: T; expiresAt: number } | undefined;
  return () => {
    if (ttlMs > 0 && cached !== undefined && cached.expiresAt > now()) {
      return Promise.resolve(cached.value);
    }
    inFlight ??= read().then(
      (value) => {
        inFlight = undefined;
        if (ttlMs > 0) {
          cached = { value, expiresAt: now() + ttlMs };
        }
        return value;
      },
      (error: unknown) => {
        inFlight = undefined;
        throw error;
      },
    );
    return inFlight;
  };
}
