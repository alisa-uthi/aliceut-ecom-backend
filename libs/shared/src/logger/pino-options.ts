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

interface RequestWithBody extends IncomingMessage {
  body?: unknown;
  raw?: { body?: unknown };
}

/**
 * pino-http options per observability.md 2 and 3: JSON envelope (timestamp, level, service,
 * module, correlationId, requestId, userId, message), header redaction, sanitised request body.
 *
 * Top-level keys are reserved for the envelope and HTTP transport fields; domain data is nested
 * under `context` by callers. Request URLs have sensitive query values masked, and the response
 * serializer keeps the status code only, so `Set-Cookie` and other response headers never reach
 * the log.
 */
export function buildPinoHttpOptions(input: PinoOptionsInput): Options<IncomingMessage, ServerResponse> {
  const sanitize = buildSanitizer(input.sensitiveKeys, input.maxBodyLogBytes);
  return {
    autoLogging: true,
    quietReqLogger: false,
    level: input.level,
    messageKey: 'message',
    timestamp: (): string => `,"timestamp":"${new Date().toISOString()}"`,
    formatters: { level: (label: string) => ({ level: label }) },
    base: { service: input.service },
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
    serializers: {
      req: (req: { method?: string; url?: string; raw?: RequestWithBody }) => ({
        method: req.method,
        url: maskUrl(req.url, input.sensitiveKeys),
        body: req.raw?.body ? sanitize(req.raw.body) : undefined,
      }),
      res: (res: { statusCode?: number }) => ({ statusCode: res.statusCode }),
    },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'res.headers["set-cookie"]',
      ],
      censor: '[Redacted]',
    },
    ...(input.pretty ? { transport: { target: 'pino-pretty', options: { colorize: true } } } : {}),
  };
}
