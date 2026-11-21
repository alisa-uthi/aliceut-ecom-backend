import 'reflect-metadata';

import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { correlationMiddlewareFn, parseSensitiveKeys, StructuredLogger, type LogLevel } from '@lib/shared';

import { AppModule } from './app.module';
import { configureApp } from './bootstrap';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  const config = app.get(ConfigService);

  const logger = new StructuredLogger({
    service: config.getOrThrow<string>('SERVICE_NAME'),
    level: config.getOrThrow<LogLevel>('LOG_LEVEL'),
    sensitiveKeys: parseSensitiveKeys(config.get<string>('LOG_SENSITIVE_KEYS')),
    maxBodyBytes: config.getOrThrow<number>('LOG_MAX_BODY_BYTES'),
  });
  app.useLogger(logger);
  // Opens the correlation context before any Nest layer, so even pipe and filter logs carry it.
  app.use(correlationMiddlewareFn);
  configureApp(app, logger);

  app.enableShutdownHooks();
  await app.listen(config.getOrThrow<number>('PORT'));
}

void bootstrap();
