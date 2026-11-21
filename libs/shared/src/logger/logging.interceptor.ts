import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { Logger } from 'nestjs-pino';
import { tap, type Observable } from 'rxjs';

import { buildSanitizer, type Sanitizer } from './log-sanitizer';
import { LogConfig } from './log.config';
import { maskUrl } from './mask-url';

/**
 * Logs the sanitised response body (pino-http cannot: the stream is consumed). Register
 * globally after app.useLogger() (observability.md 2).
 *
 * Logging must never fail a response: the sanitiser and the log call are both guarded.
 * Error responses are logged by pino-http's "request completed" line and, for 5xx, by the
 * exception filter, so this interceptor covers successful responses only.
 */
@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly sanitize: Sanitizer;
  private readonly sensitiveKeys: ReadonlySet<string>;

  constructor(
    private readonly logger: Logger,
    config: ConfigService,
  ) {
    const log = config.getOrThrow<LogConfig>('log');
    this.sensitiveKeys = new Set(log.sensitiveKeys);
    this.sanitize = buildSanitizer(this.sensitiveKeys, log.maxBodyLogBytes);
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(
      tap((body) => {
        try {
          // One object: nestjs-pino does not merge an object passed as a second argument.
          // correlationId is added to every line by the pino `mixin`.
          this.logger.log({
            message: 'Response',
            direction: 'outgoing',
            method: req.method,
            url: maskUrl(req.url, this.sensitiveKeys),
            statusCode: res.statusCode,
            body: this.sanitize(body),
          });
        } catch {
          // Observability is best effort: a logging fault must not turn a success into a failure.
        }
      }),
    );
  }
}
