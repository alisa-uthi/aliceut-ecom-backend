import { CatalogHttpModule } from '@catalog/http';
import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { PricingHttpModule } from '@pricing/http';

import { CartHttpModule } from '@cart/http';
import { IdentityHttpModule } from '@identity/http';
import { MinioModule, minioOptionsFromEnv } from '@lib/integrations/minio';
import { HealthModule, MetricsModule } from '@lib/platform';
import { TokenRevocationModule } from '@lib/platform/redis';
import { AppLoggerModule, CorrelationMiddleware, JwtAuthGuard } from '@lib/shared';
import { SearchHttpModule } from '@search/http';

import { API_ENV_FILE_PATHS, API_ENV_VALIDATION_OPTIONS, apiEnvSchema } from './config/env.validation';
import { DatabaseModule } from './database/database.module';
import { InterimReadersModule } from './interim/interim-readers.module';

// forRoot validates the environment and copies the validated values, defaults included, into process.env as it runs, so it is called
// BEFORE anything below reads process.env.
const configModule = ConfigModule.forRoot({
  isGlobal: true,
  envFilePath: API_ENV_FILE_PATHS,
  validationSchema: apiEnvSchema,
  validationOptions: API_ENV_VALIDATION_OPTIONS,
});

// The OBJECT_STORAGE port (libs/contracts) bound to MinIO. The public endpoint is an explicit, validated value, never a guess (ADR-0023).
// Identity is the first consumer.
const minioModule = MinioModule.register(minioOptionsFromEnv(process.env));

// One dynamic-module object, shared: the cart imports the catalog instance that exports CATALOG_OFFER_SUMMARY_READER.
const catalogModule = CatalogHttpModule.register({ providers: [PricingHttpModule, InterimReadersModule] });

/**
 * Composition root. Each feature module lands here in the commit that implements it
 * (backend-module-architecture 9).
 */
@Module({
  imports: [
    configModule,
    AppLoggerModule.forRoot(),
    DatabaseModule,
    HealthModule.forApi(),
    MetricsModule,
    TokenRevocationModule,
    PricingHttpModule,
    catalogModule,
    CartHttpModule.register({ providers: [catalogModule, PricingHttpModule, InterimReadersModule] }),
    SearchHttpModule.register({ displayRates: [PricingHttpModule] }),
    IdentityHttpModule.register({ providers: [InterimReadersModule, minioModule] }),
  ],
  // Every route is protected unless it carries @SkipJwtAuth() (api-design/auth.md guard matrix).
  providers: [{ provide: APP_GUARD, useClass: JwtAuthGuard }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*path');
  }
}
