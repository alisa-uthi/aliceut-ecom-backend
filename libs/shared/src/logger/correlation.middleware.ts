import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { correlationStorage } from './correlation-context';
import { uuidv7 } from '../uuidv7/uuidv7';


export const CORRELATION_HEADER = 'x-correlation-id';
export const CORRELATION_RESPONSE_HEADER = 'X-Correlation-ID';
const MAX_CORRELATION_ID_LENGTH = 128;
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

/** Accept a client id only when it is short and header-safe; otherwise mint a fresh one. */
export function resolveCorrelationId(header: string | string[] | undefined): string {
  const candidate = Array.isArray(header) ? header[0] : header;
  const trimmed = candidate?.trim();
  if (trimmed && trimmed.length <= MAX_CORRELATION_ID_LENGTH && SAFE_ID.test(trimmed)) {
    return trimmed;
  }
  return uuidv7();
}

/**
 * Reads or generates the correlation id, echoes it on the response (success and error alike,
 * because it is set before the handler runs) and opens the AsyncLocalStorage context.
 */
@Injectable()
export class CorrelationMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const correlationId = resolveCorrelationId(req.headers[CORRELATION_HEADER]);
    req.headers[CORRELATION_HEADER] = correlationId;
    res.setHeader(CORRELATION_RESPONSE_HEADER, correlationId);
    correlationStorage.run({ correlationId }, () => next());
  }
}

/** Plain-function form for `app.use()` in main.ts, so the context opens before any Nest layer. */
export function correlationMiddlewareFn(req: Request, res: Response, next: NextFunction): void {
  new CorrelationMiddleware().use(req, res, next);
}
