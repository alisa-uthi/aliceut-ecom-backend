import 'reflect-metadata';

import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { configureApp, configureObservability } from '@lib/shared';

import { WorkersModule } from './workers.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(WorkersModule, { bufferLogs: true });
  const logger = configureObservability(app);
  // Same prefix, versioning, pipe and filter as `api`, so the probe path is /api/v1/health.
  // No origins: workers serves no browser.
  configureApp(app, logger);

  app.enableShutdownHooks();
  await app.listen(app.get(ConfigService).getOrThrow<number>('PORT_WORKERS'));
}

void bootstrap();
