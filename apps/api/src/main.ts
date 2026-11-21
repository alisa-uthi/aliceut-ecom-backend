import 'reflect-metadata';

import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { configureApp, configureObservability } from '@lib/shared';

import { AppModule } from './app.module';
import { setupSwagger } from './openapi/openapi';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  const config = app.get(ConfigService);
  const logger = configureObservability(app);
  configureApp(app, logger, { allowedOrigins: config.getOrThrow<string>('ALLOWED_ORIGINS') });
  setupSwagger(app);

  app.enableShutdownHooks();
  await app.listen(config.getOrThrow<number>('PORT'));
}

void bootstrap();
