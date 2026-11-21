import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Options } from 'pino-http';

import { correlationStorage } from './correlation-context';
import { CORRELATION_HEADER, CORRELATION_RESPONSE_HEADER, resolveCorrelationId } from './correlation.middleware';
import { buildSanitizer } from './log-sanitizer';
import { maskUrl } from './mask-url';

export interface PinoOptionsInput {
  service: string;
  level: string;
  sensitiveKeys: ReadonlySet<string>;
  maxBodyLogBytes: number;
  pretty: boolean;
}

interface ExpressLikeRequest extends IncomingMessage {
  body?: unknown;
  originalUrl?: string;
}

interface ExpressLikeResponse extends ServerResponse {
  locals?: { responseBody?: unknown };
}

export const INCOMING_MESSAGE = 'Incoming request';
export const INCOMING_FAILED_MESSAGE = 'Incoming request failed';

/** Level follows the outcome (ADR-0032): info below 400, warn for 4xx, error for 5xx or an error. */
export function levelForStatus(status: number, failed: boolean): 'info' | 'warn' | 'error' {
  if (failed || status >= 500) {
    return 'error';
  }
  return status >= 400 ? 'warn' : 'info';
}

/**
 * pino-http options per observability.md 2 and 3 and ADR-0032: ONE line per incoming call, written
 * when the response finishes, carrying `direction`, `method`, the query-masked `url`, `status`,
 * `durationMs`, `requestBody` and `responseBody`.
 *
 * - The response body is read from `res.locals.responseBody`, which LoggingInterceptor (success)
 *   and GlobalExceptionFilter (4xx and 5xx) fill with an already-sanitised value.
 * - `quietReqLogger` and `quietResLogger` keep the `req` and `res` objects off every other line;
 *   the finish line is built from flat fields, never from the objects, so headers (and
 *   `Set-Cookie`) cannot reach the log.
 * - Top-level keys are reserved for the envelope and HTTP fields; domain data is nested under
 *   `context` by callers.
 */
export function buildPinoHttpOptions(input: PinoOptionsInput): Options<IncomingMessage, ServerResponse> {
  const sanitize = buildSanitizer(input.sensitiveKeys, input.maxBodyLogBytes);

  const callFields = (req: ExpressLikeRequest, res: ExpressLikeResponse): Record<string, unknown> => {
    try {
      return {
        direction: 'incoming',
        method: req.method,
        url: maskUrl(req.originalUrl ?? req.url, input.sensitiveKeys),
        status: res.statusCode,
        requestBody: req.body ? sanitize(req.body) : undefined,
        responseBody: res.locals?.responseBody,
      };
    } catch {
      // Logging must never fail a request.
      return { direction: 'incoming' };
    }
  };

  return {
    autoLogging: true,
    quietReqLogger: true,
    quietResLogger: true,
    level: input.level,
    messageKey: 'message',
    timestamp: (): string => `,"timestamp":"${new Date().toISOString()}"`,
    formatters: { level: (label: string) => ({ level: label }) },
    base: { service: input.service },
    // pino-http reports its own timer as `responseTime`; the log key is `durationMs`.
    customAttributeKeys: { responseTime: 'durationMs' },
    // Every line, including non-HTTP ones, carries the ALS correlation context.
    mixin: () => {
      const store = correlationStorage.getStore();
      return {
        correlationId: store?.correlationId ?? null,
        requestId: store?.correlationId ?? null,
        userId: store?.userId ?? null,
      };
    },
    genReqId: (req, res) => {
      // The correlation middleware is the single entry point; reuse its id when it already ran.
      const id = correlationStorage.getStore()?.correlationId ?? resolveCorrelationId(req.headers[CORRELATION_HEADER]);
      req.headers[CORRELATION_HEADER] = id;
      res.setHeader(CORRELATION_RESPONSE_HEADER, id);
      return id;
    },
    customLogLevel: (_req, res, err) => levelForStatus(res.statusCode, err !== undefined),
    customSuccessMessage: (_req, res) => (res.statusCode >= 400 ? INCOMING_FAILED_MESSAGE : INCOMING_MESSAGE),
    customErrorMessage: () => INCOMING_FAILED_MESSAGE,
    // The default objects carry `res` (and `err`); replace them with the duration alone so the
    // finish line is flat. The HTTP fields come from customProps below.
    customSuccessObject: (_req, _res, value) => ({ durationMs: (value as Record<string, unknown>)['durationMs'] }),
    customErrorObject: (_req, _res, _err, value) => ({ durationMs: (value as Record<string, unknown>)['durationMs'] }),
    customProps: (req, res) => callFields(req, res),
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]', 'res.headers["set-cookie"]'],
      censor: '[Redacted]',
    },
    ...(input.pretty ? { transport: { target: 'pino-pretty', options: { colorize: true } } } : {}),
  };
}
