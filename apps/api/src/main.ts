import 'reflect-metadata';

import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { MetricsRegistry, mountMetricsRoute } from '@lib/platform';
import { configureApp, configureObservability, parseTrustProxy } from '@lib/shared';

import { AppModule } from './app.module';
import { setupSwaggerUnlessProduction } from './openapi/openapi';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  const config = app.get(ConfigService);
  const logger = configureObservability(app);
  configureApp(app, logger, {
    allowedOrigins: config.getOrThrow<string>('ALLOWED_ORIGINS'),
    trustProxy: parseTrustProxy(config.get<string>('TRUST_PROXY')),
  });
  // Outside the prefix and the version, and not in the OpenAPI document (a raw route, not a controller).
  mountMetricsRoute(app, config.getOrThrow<string>('METRICS_PATH'), app.get(MetricsRegistry));
  // Swagger UI only outside production; the committed OpenAPI JSON is generated separately.
  setupSwaggerUnlessProduction(app, config.get<string>('NODE_ENV'));

  app.enableShutdownHooks();
  await app.listen(config.getOrThrow<number>('PORT'));
}

void bootstrap();
