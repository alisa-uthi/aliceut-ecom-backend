import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PricingHttpModule } from '@pricing/http';


import { HealthModule, MetricsModule } from '@lib/platform';
import { AppLoggerModule, CorrelationMiddleware } from '@lib/shared';
import { SearchHttpModule } from '@search/http';

import { API_ENV_FILE_PATHS, API_ENV_VALIDATION_OPTIONS, apiEnvSchema } from './config/env.validation';
import { DatabaseModule } from './database/database.module';

/**
 * Composition root. Each feature module lands here in the commit that implements it
 * (backend-module-architecture 9).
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
    DatabaseModule,
    HealthModule.forApi(),
    MetricsModule,
    PricingHttpModule,
    SearchHttpModule.register({ displayRates: [PricingHttpModule] }),
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*path');
  }
}
