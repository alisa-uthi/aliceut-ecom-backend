import 'reflect-metadata';

import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';

import { correlationMiddlewareFn, LoggingInterceptor } from '@lib/shared';

import { AppModule } from './app.module';
import { configureApp } from './bootstrap';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  const logger = app.get(Logger);
  app.useLogger(logger);
  // Opens the correlation context before any Nest layer, so even pipe and filter logs carry it.
  app.use(correlationMiddlewareFn);
  configureApp(app, logger);
  app.useGlobalInterceptors(app.get(LoggingInterceptor));

  app.enableShutdownHooks();
  await app.listen(app.get(ConfigService).getOrThrow<number>('PORT'));
}

void bootstrap();
