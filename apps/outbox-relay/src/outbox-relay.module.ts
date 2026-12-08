import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { HealthModule } from '@lib/platform';
import { OutboxRelayModule } from '@lib/platform/relay';
import { AppLoggerModule, CorrelationMiddleware } from '@lib/shared';

import {
  OUTBOX_RELAY_ENV_FILE_PATHS,
  OUTBOX_RELAY_ENV_VALIDATION_OPTIONS,
  outboxRelayAppEnvSchema,
} from './config/env.validation';
import { DatabaseModule } from './database/database.module';
import { OutboxRelayHealthController } from './health/outbox-relay-health.controller';
import { OutboxRelayMetricsModule } from './metrics/outbox-relay-metrics.module';

/**
 * Root module of the `outbox-relay` process: the one relay for every domain's `platform.outbox_event` rows (it holds
 * the advisory lock, so a second replica only idles). It validates only the environment it reads. The process serves
 * HTTP solely for /api/v1/health and /metrics.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: OUTBOX_RELAY_ENV_FILE_PATHS,
      validationSchema: outboxRelayAppEnvSchema,
      validationOptions: OUTBOX_RELAY_ENV_VALIDATION_OPTIONS,
    }),
    AppLoggerModule.forRoot(),
    HealthModule.forRelay(),
    DatabaseModule,
    OutboxRelayModule,
    OutboxRelayMetricsModule,
  ],
  controllers: [OutboxRelayHealthController],
})
export class OutboxRelayAppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*path');
  }
}
