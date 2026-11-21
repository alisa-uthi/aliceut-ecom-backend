/**
 * Base class for every domain and application error (backend-coding-standards 5.1).
 *
 * `message` is returned to the client verbatim, so write it for the caller. Anything an operator
 * needs and a caller must not see (table names, cache state, ids) goes in `context`, which the
 * exception filter logs and never returns.
 *
 * Every `code` must have an entry in APP_ERROR_STATUS_MAP; the 422 fallback is a safety net.
 */
export abstract class AppError extends Error {
  abstract readonly code: string;

  readonly context: Record<string, unknown> | undefined;

  constructor(message: string, context?: Record<string, unknown>) {
    super(message);
    this.name = this.constructor.name;
    this.context = context;
  }
}
