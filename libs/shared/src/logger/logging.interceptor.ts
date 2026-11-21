import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { tap, type Observable } from 'rxjs';

import { buildSanitizer, type Sanitizer } from './log-sanitizer';
import { LogConfig } from './log.config';

/**
 * Hands the sanitised response body to pino-http (ADR-0032): pino-http writes the one
 * "Incoming request" line when the response finishes, but cannot see the body (the stream is
 * consumed), so this interceptor leaves it on `res.locals.responseBody` for it to read. It writes
 * no log line of its own. Register globally (observability.md 2).
 *
 * Error responses never reach `tap`; GlobalExceptionFilter fills `res.locals.responseBody` for
 * 4xx and 5xx. Logging must never fail a response, so the sanitiser call is guarded.
 */
@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly sanitize: Sanitizer;

  constructor(config: ConfigService) {
    const log = config.getOrThrow<LogConfig>('log');
    this.sanitize = buildSanitizer(new Set(log.sensitiveKeys), log.maxBodyLogBytes);
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(
      tap((body) => {
        try {
          res.locals['responseBody'] = this.sanitize(body);
        } catch {
          // Observability is best effort: a logging fault must not turn a success into a failure.
        }
      }),
    );
  }
}
