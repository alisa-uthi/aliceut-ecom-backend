import { Controller, Get, Module, type MiddlewareConsumer, type NestModule, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { DataSource } from 'typeorm';

import { HealthModule, HealthService, JobLock, JobRegistry, MetricsModule, PlatformModule, toHealthResponse, type HealthReport } from '@lib/platform';
import { AppLoggerModule, CorrelationMiddleware, HttpLoggingModule, SkipJwtAuth } from '@lib/shared';

import { PrometheusFxRateMetrics } from './fx-rate-metrics';
import { FX_RATE_METRICS } from './fx-rate-metrics.port';
import { FX_RATE_PROVIDER } from './fx-rate-provider.port';
import { FxRateScheduler } from './fx-rate.scheduler';
import { fxRefreshEnvSchema } from './fx-refresh.env';
import { OpenErApiProvider } from './open-er-api.provider';
import { RefreshFxRatesHandler } from './refresh-fx-rates.handler';
import { PRICING_ENV_FILE_PATHS, PRICING_ENV_VALIDATION_OPTIONS } from '../../config/env.validation';
import { PRICING_CLOCK, PRICING_OPTIONS, type PricingJobsOptions } from '../../config/pricing.options';
import { PRICING_REPOSITORY } from '../../domain/repositories/pricing.repository.interface';
import { PricingDatabaseModule } from '../../persistence/pricing-database.module';
import { PricingTypeOrmRepository } from '../../persistence/pricing.typeorm-repository';

/** `GET /api/v1/health` of the fx-refresh process: Postgres only (see HealthModule.forScheduler). */
@Controller('health')
export class FxRefreshHealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  @SkipJwtAuth()
  async check(): Promise<{ data: HealthReport }> {
    return toHealthResponse(await this.health.checkAll());
  }
}

/**
 * Root module of the `pricing-fx-refresh` process. Validates only the environment it reads. `ScheduleModule.forRoot()`
 * is imported here and nowhere else in this process. The single outbox relay stays in `apps/workers`: this process
 * only writes `fx_rate.updated` rows through the platform outbox, in the same transaction as the rate change.
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: PRICING_ENV_FILE_PATHS,
      validationSchema: fxRefreshEnvSchema,
      validationOptions: PRICING_ENV_VALIDATION_OPTIONS,
    }),
    AppLoggerModule.forRoot(),
    HealthModule.forScheduler(),
    PricingDatabaseModule,
    MetricsModule,
    PlatformModule,
    HttpLoggingModule.register(),
    ScheduleModule.forRoot(),
  ],
  controllers: [FxRefreshHealthController],
  providers: [
    { provide: PRICING_REPOSITORY, useClass: PricingTypeOrmRepository },
    {
      provide: PRICING_OPTIONS,
      inject: [ConfigService],
      useFactory: (config: ConfigService): PricingJobsOptions => ({
        fxStaleAfterHours: config.getOrThrow<number>('FX_STALE_AFTER_HOURS'),
        fxProviderUrl: config.getOrThrow<string>('FX_PROVIDER_URL'),
        fxProviderTimeoutMs: config.getOrThrow<number>('FX_PROVIDER_TIMEOUT_MS'),
        fxMaxMoveFactor: config.getOrThrow<number>('FX_MAX_MOVE_FACTOR'),
      }),
    },
    { provide: PRICING_CLOCK, useValue: (): Date => new Date() },
    { provide: FX_RATE_PROVIDER, useClass: OpenErApiProvider },
    { provide: FX_RATE_METRICS, useClass: PrometheusFxRateMetrics },
    RefreshFxRatesHandler,
    JobRegistry,
    JobLock,
    FxRateScheduler,
  ],
})
export class FxRefreshModule implements NestModule, OnApplicationBootstrap {
  constructor(
    private readonly registry: JobRegistry,
    private readonly dataSource: DataSource,
  ) {}

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationMiddleware).forRoutes('*path');
  }

  /** Every job registered itself in its own onModuleInit, so by now the list is complete. */
  async onApplicationBootstrap(): Promise<void> {
    await this.registry.assertDistinctLockKeys(async (name) => {
      const rows = await this.dataSource.query<Array<{ hash: number }>>('SELECT hashtext($1) AS hash', [name]);
      return Number(rows[0]?.hash);
    });
  }
}
