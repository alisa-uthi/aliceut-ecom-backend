import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { HealthModule, MetricsModule } from '@lib/platform';
import { AppLoggerModule, CorrelationMiddleware } from '@lib/shared';

import { API_ENV_FILE_PATHS, API_ENV_VALIDATION_OPTIONS, apiEnvSchema } from './config/env.validation';

/**
 * Composition root. Sprint 0 wires no feature module: each lands here in the commit that
 * implements it (backend-module-architecture 9).
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: API_ENV_FILE_PATHS,
      validationSchema: apiEnvSchema,
      validationOptions: API_ENV_VALIDATION_OPTIONS,
    }),
    AppLoggerModule.forRoot(),
    HealthModule.forApi(),
    MetricsModule,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*path');
  }
}
