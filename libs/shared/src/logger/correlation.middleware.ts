import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

import { correlationStorage } from './correlation-context';
import { isUuid, uuidv7 } from '../uuid/uuid';


export const CORRELATION_HEADER = 'x-correlation-id';
export const CORRELATION_RESPONSE_HEADER = 'X-Correlation-ID';

/**
 * A client id is accepted only when it is a valid UUID of any version: the id is copied into
 * platform.outbox_event.correlation_id (a UUID column) and echoed as a response header, so
 * anything else, hostile or merely malformed, is replaced by a minted UUIDv7.
 */
export function resolveCorrelationId(header: string | string[] | undefined): string {
  const candidate = Array.isArray(header) ? header[0] : header;
  const trimmed = candidate?.trim();
  return trimmed && isUuid(trimmed) ? trimmed : uuidv7();
}

/**
 * The single correlation entry point. Reads or mints the id, echoes it on the response (success
 * and error alike, because it is set before the handler runs) and opens the AsyncLocalStorage
 * context. If a context already exists for this request it is reused, never nested.
 */
@Injectable()
export class CorrelationMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const existing = correlationStorage.getStore();
    const correlationId = existing?.correlationId ?? resolveCorrelationId(req.headers[CORRELATION_HEADER]);
    req.headers[CORRELATION_HEADER] = correlationId;
    res.setHeader(CORRELATION_RESPONSE_HEADER, correlationId);
    if (existing) {
      next();
      return;
    }
    correlationStorage.run({ correlationId }, () => next());
  }
}

const middleware = new CorrelationMiddleware();

/** Plain-function form for `app.use()`, so the context opens before any Nest layer. */
export function correlationMiddlewareFn(req: Request, res: Response, next: NextFunction): void {
  middleware.use(req, res, next);
}
