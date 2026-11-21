import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { AppLoggerModule, CorrelationMiddleware } from '@lib/shared';

import { API_ENV_FILE_PATHS, API_ENV_VALIDATION_OPTIONS, apiEnvSchema } from './config/env.validation';
import { MockModule } from './mock/mock.module'; // TEMPORARY mock-trace: delete with apps/api/src/mock/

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
    MockModule, // TEMPORARY mock-trace: delete with apps/api/src/mock/
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*path');
  }
}
