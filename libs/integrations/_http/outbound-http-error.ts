/**
 * A failed outbound HTTP call. `reason` is a fixed tag (`timeout`, `network_error`, `rate_limited`,
 * `http_<status>`, `response_too_large`), so the message can never carry the request URL. The original
 * error stays on `cause` for callers that log or re-throw it. Apps map this to their own domain error.
 */
export class OutboundHttpError extends Error {
  constructor(
    readonly reason: string,
    readonly status?: number,
    cause?: unknown,
  ) {
    super(reason, cause === undefined ? undefined : { cause });
    this.name = 'OutboundHttpError';
  }
}
