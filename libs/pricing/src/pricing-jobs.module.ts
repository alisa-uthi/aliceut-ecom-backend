import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PlatformModule } from '@lib/platform';
import { HttpLoggingModule } from '@lib/shared';

import { RefreshFxRatesHandler } from './application/commands/refresh-fx-rates.handler';
import { PricingApplicationService } from './application/pricing.application-service';
import { PRICING_CLOCK, PRICING_OPTIONS, type PricingJobsOptions } from './application/pricing.options';
import { GetDisplayRateHandler } from './application/queries/get-display-rate.handler';
import { GetEffectivePriceHandler } from './application/queries/get-effective-price.handler';
import { FX_RATE_PROVIDER } from './domain/ports/fx-rate-provider.port';
import { PRICING_REPOSITORY } from './domain/repositories/pricing.repository.interface';
import { PricingTypeOrmRepository } from './infrastructure/persistence/pricing.typeorm-repository';
import { OpenErApiProvider } from './infrastructure/provider/open-er-api.provider';

/**
 * What `apps/workers` imports: the same application service as the API but with the FX refresh wired and
 * no controller. Needs a global `DataSource`, ConfigService (FX_STALE_AFTER_HOURS, FX_PROVIDER_URL,
 * FX_PROVIDER_TIMEOUT_MS, FX_MAX_MOVE_FACTOR) and the importing app's `FX_RATE_METRICS` provider, which this module does not own.
 */
@Module({
  imports: [PlatformModule, HttpLoggingModule.register()],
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
    GetEffectivePriceHandler,
    GetDisplayRateHandler,
    RefreshFxRatesHandler,
    PricingApplicationService,
  ],
  exports: [PricingApplicationService],
})
export class PricingJobsModule {}
