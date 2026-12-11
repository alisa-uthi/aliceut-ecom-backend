/**
 * A failure while projecting an event into the products index. `retryable` is the one fact the
 * consumer runtime needs: true for an outage or a transient answer (the same message may succeed
 * later), false for a message or request that can never succeed (bad payload, mapping rejection).
 *
 * `status` is the Elasticsearch HTTP status when the failure was an answer from it. The message may carry a slice of the
 * Elasticsearch response body, so the runtime logs `name` and `status` and keeps the message for debug only.
 */
export class SearchIndexingError extends Error {
  readonly status: number | undefined;

  constructor(
    message: string,
    readonly retryable: boolean,
    options?: { cause?: unknown; status?: number },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'SearchIndexingError';
    this.status = options?.status;
  }
}
