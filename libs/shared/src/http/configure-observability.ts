import type { INestApplication } from '@nestjs/common';
import { Logger } from 'nestjs-pino';

import { correlationMiddlewareFn } from '../logger/correlation.middleware';
import { LoggingInterceptor } from '../logger/logging.interceptor';

/**
 * Observability wiring shared by both apps (observability.md 2 and 4): the nestjs-pino logger,
 * the correlation context opened before any Nest layer, and the response-body interceptor.
 * Returns the logger so `configureApp` can hand it to the exception filter.
 */
export function configureObservability(app: INestApplication): Logger {
  const logger = app.get(Logger);
  app.useLogger(logger);
  app.use(correlationMiddlewareFn);
  app.useGlobalInterceptors(app.get(LoggingInterceptor));
  return logger;
}
