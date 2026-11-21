import 'reflect-metadata';

import { VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';

import { correlationMiddlewareFn, LoggingInterceptor } from '@lib/shared';

import { WorkersModule } from './workers.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(WorkersModule, { bufferLogs: true });
  app.useLogger(app.get(Logger));
  app.use(correlationMiddlewareFn);
  // Same prefix and versioning as `api`, so the probe path is identical: /api/v1/health.
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.useGlobalInterceptors(app.get(LoggingInterceptor));

  app.enableShutdownHooks();
  await app.listen(app.get(ConfigService).getOrThrow<number>('PORT_WORKERS'));
}

void bootstrap();
