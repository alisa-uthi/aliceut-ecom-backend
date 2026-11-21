import 'reflect-metadata';

import { VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { parseSensitiveKeys, StructuredLogger, type LogLevel } from '@lib/shared';

import { WorkersModule } from './workers.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(WorkersModule, { bufferLogs: true });
  const config = app.get(ConfigService);

  app.useLogger(
    new StructuredLogger({
      service: config.getOrThrow<string>('SERVICE_NAME'),
      level: config.getOrThrow<LogLevel>('LOG_LEVEL'),
      sensitiveKeys: parseSensitiveKeys(config.get<string>('LOG_SENSITIVE_KEYS')),
      maxBodyBytes: config.getOrThrow<number>('LOG_MAX_BODY_BYTES'),
    }),
  );
  // Same prefix and versioning as `api`, so the probe path is identical: /api/v1/health.
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  app.enableShutdownHooks();
  await app.listen(config.getOrThrow<number>('PORT_WORKERS'));
}

void bootstrap();
