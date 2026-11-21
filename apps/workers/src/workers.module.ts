import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { HealthModule } from '@lib/platform';
import { AppLoggerModule, CorrelationMiddleware } from '@lib/shared';

import { WORKERS_ENV_FILE_PATHS, WORKERS_ENV_VALIDATION_OPTIONS, workersEnvSchema } from './config/env.validation';
import { WorkersHealthController } from './health/workers-health.controller';

/**
 * Workers composition root. Sprint 0 wires no outbox relay, consumer or scheduler: each is added
 * here with the module that owns it. The process still serves HTTP, solely for /api/v1/health.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: WORKERS_ENV_FILE_PATHS,
      validationSchema: workersEnvSchema,
      validationOptions: WORKERS_ENV_VALIDATION_OPTIONS,
    }),
    AppLoggerModule.forRoot(),
    HealthModule.forWorkers(),
  ],
  controllers: [WorkersHealthController],
})
export class WorkersModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*path');
  }
}
