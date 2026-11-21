import type { IncomingMessage, ServerResponse } from 'node:http';

import type { Options } from 'pino-http';


import { correlationStorage } from './correlation-context';
import { CORRELATION_HEADER, CORRELATION_RESPONSE_HEADER, resolveCorrelationId } from './correlation.middleware';
import { buildSanitizer } from './log-sanitizer';
import { uuidv7 } from '../uuidv7/uuidv7';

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
      // Authoritative whichever middleware runs first: the id is written back so both agree.
      const id = resolveCorrelationId(req.headers[CORRELATION_HEADER]) || uuidv7();
      req.headers[CORRELATION_HEADER] = id;
      res.setHeader(CORRELATION_RESPONSE_HEADER, id);
      return id;
    },
    customProps: (req) => ({ correlationId: req.id, requestId: req.id }),
    serializers: {
      req: (req: { method?: string; url?: string; raw?: RequestWithBody }) => ({
        method: req.method,
        url: req.url,
        body: req.raw?.body ? sanitize(req.raw.body) : undefined,
      }),
    },
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]'],
      censor: '[Redacted]',
    },
    ...(input.pretty ? { transport: { target: 'pino-pretty', options: { colorize: true } } } : {}),
  };
}
