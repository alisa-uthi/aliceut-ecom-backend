import { VersioningType, type INestApplication, type LoggerService } from '@nestjs/common';

import { createGlobalValidationPipe } from '@lib/shared';

import { GlobalExceptionFilter } from './filters/global-exception.filter';

export const GLOBAL_PREFIX = 'api';
export const DEFAULT_API_VERSION = '1';

/**
 * Global HTTP configuration shared by main.ts and the integration tests, so a test exercises the
 * exact pipe, filter, prefix and versioning production runs (module-architecture 8.1 and 9).
 * The version lives in URI versioning, never in the prefix.
 */
export function configureApp(app: INestApplication, logger: LoggerService): void {
  app.setGlobalPrefix(GLOBAL_PREFIX);
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: DEFAULT_API_VERSION });
  app.useGlobalPipes(createGlobalValidationPipe());
  app.useGlobalFilters(new GlobalExceptionFilter(logger));
}
