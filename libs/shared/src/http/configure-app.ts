import { VersioningType, type INestApplication, type LoggerService } from '@nestjs/common';
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import { ConfigService } from '@nestjs/config';

import { GlobalExceptionFilter } from './global-exception.filter';
import type { TrustProxySetting } from './trust-proxy';
import { LogConfig } from '../logger/log.config';
import { createGlobalValidationPipe } from '../validation/validation';


export const GLOBAL_PREFIX = 'api';
export const DEFAULT_API_VERSION = '1';
export const DEFAULT_ALLOWED_ORIGINS = 'http://localhost:4200,http://localhost:4201,http://localhost:4202';

export const CORS_ALLOWED_HEADERS = ['Content-Type', 'Authorization', 'X-Correlation-ID', 'Idempotency-Key'];
/** Without this a browser on another origin cannot read the correlation id (observability.md 4). */
export const CORS_EXPOSED_HEADERS = ['X-Correlation-ID'];

export interface ConfigureAppOptions {
  /** Comma-separated origins. Omit for a process that serves no browser (workers). */
  allowedOrigins?: string;
  /**
   * Express `trust proxy` (see parseTrustProxy). Omitted or `false` trusts no proxy, so X-Forwarded-For cannot choose the
   * address a per-IP limit is keyed on. Behind one reverse proxy or load balancer set 1; behind a CDN plus a balancer, 2.
   */
  trustProxy?: TrustProxySetting;
}

export function parseAllowedOrigins(raw: string): string[] {
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

export function buildCorsOptions(allowedOrigins: string): CorsOptions {
  return {
    origin: parseAllowedOrigins(allowedOrigins),
    credentials: true,
    allowedHeaders: CORS_ALLOWED_HEADERS,
    exposedHeaders: CORS_EXPOSED_HEADERS,
  };
}

/**
 * Global HTTP configuration shared by both apps and the integration tests, so a test exercises the
 * exact prefix, versioning, pipe, filter and CORS policy production runs (module-architecture
 * 8.1 and 9). The version lives in URI versioning, never in the prefix. Correlation middleware,
 * the pino logger and the logging interceptor are wired by `configureObservability`.
 */
export function configureApp(app: INestApplication, logger: LoggerService, options: ConfigureAppOptions = {}): void {
  (app as unknown as { set: (key: string, value: unknown) => void }).set('trust proxy', options.trustProxy ?? false);
  app.setGlobalPrefix(GLOBAL_PREFIX);
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: DEFAULT_API_VERSION });
  app.useGlobalPipes(createGlobalValidationPipe());
  // The error-response log line goes through the same sanitiser settings as every other body.
  const log = app.get(ConfigService).getOrThrow<LogConfig>('log');
  app.useGlobalFilters(
    new GlobalExceptionFilter(logger, { sensitiveKeys: new Set(log.sensitiveKeys), maxBodyLogBytes: log.maxBodyLogBytes }),
  );
  if (options.allowedOrigins !== undefined) {
    app.enableCors(buildCorsOptions(options.allowedOrigins));
  }
}
