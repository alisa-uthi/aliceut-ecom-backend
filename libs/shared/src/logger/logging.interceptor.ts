import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { Logger } from 'nestjs-pino';
import { tap, type Observable } from 'rxjs';

import { buildSanitizer, DEFAULT_MAX_BODY_BYTES, type Sanitizer } from './log-sanitizer';

/**
 * Logs the sanitised response body (pino-http cannot: the stream is consumed). Register
 * globally after app.useLogger() (observability.md 2).
 */
@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly sanitize: Sanitizer;

  constructor(
    private readonly logger: Logger,
    config: ConfigService,
  ) {
    this.sanitize = buildSanitizer(
      new Set(config.get<string[]>('log.sensitiveKeys', [])),
      config.get<number>('log.maxBodyLogBytes', DEFAULT_MAX_BODY_BYTES),
    );
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<Request>();
    const res = context.switchToHttp().getResponse<Response>();
    return next.handle().pipe(
      tap((body) => {
        this.logger.log({
          message: 'Response',
          direction: 'outgoing',
          method: req.method,
          url: req.url,
          statusCode: res.statusCode,
          body: this.sanitize(body),
        });
      }),
    );
  }
}
