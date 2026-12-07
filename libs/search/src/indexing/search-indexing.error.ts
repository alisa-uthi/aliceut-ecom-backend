/**
 * A failure while projecting an event into the products index. `retryable` is the one fact the
 * consumer runtime needs: true for an outage or a transient answer (the same message may succeed
 * later), false for a message or request that can never succeed (bad payload, mapping rejection).
 */
export class SearchIndexingError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SearchIndexingError';
  }
}
