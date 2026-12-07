import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { HealthModule } from '@lib/platform';
import { AppLoggerModule, CorrelationMiddleware } from '@lib/shared';

import { WORKERS_ENV_FILE_PATHS, WORKERS_ENV_VALIDATION_OPTIONS, workersEnvSchema } from './config/env.validation';
import { DatabaseModule } from './database/database.module';
import { WorkersHealthController } from './health/workers-health.controller';
import { WorkersMetricsModule } from './metrics/workers-metrics.module';
import { OutboxRelayModule } from './outbox/outbox-relay.module';
import { SchedulersModule } from './schedulers/schedulers.module';
import { SearchConsumersModule } from './search/search-consumers.module';
import { SearchIndexModule } from './search/search-index.module';

/**
 * Workers composition root. The outbox relay, the search consumer groups and the FX refresh scheduler are wired; further
 * consumers and schedulers are added here with the module that owns them. The process still serves HTTP, solely for /api/v1/health.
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
    DatabaseModule,
    OutboxRelayModule,
    SearchIndexModule,
    SearchConsumersModule,
    SchedulersModule,
    WorkersMetricsModule,
  ],
  controllers: [WorkersHealthController],
})
export class WorkersModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*path');
  }
}
