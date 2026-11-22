import 'reflect-metadata';

import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { MetricsRegistry, mountMetricsRoute } from '@lib/platform';
import { configureApp, configureObservability } from '@lib/shared';

import { WorkersModule } from './workers.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(WorkersModule, { bufferLogs: true });
  const logger = configureObservability(app);
  // Same prefix, versioning, pipe and filter as `api`, so the probe path is /api/v1/health.
  // No origins: workers serves no browser.
  configureApp(app, logger);
  // Outside the prefix and the version: the whole path is METRICS_PATH (health.md, observability.md 6).
  const config = app.get(ConfigService);
  mountMetricsRoute(app, config.getOrThrow<string>('METRICS_PATH'), app.get(MetricsRegistry));

  app.enableShutdownHooks();
  await app.listen(config.getOrThrow<number>('PORT_WORKERS'));
}

void bootstrap();
