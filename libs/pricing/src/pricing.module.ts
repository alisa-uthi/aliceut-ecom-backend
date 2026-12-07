import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PlatformModule } from '@lib/platform';

import { PricingApplicationService } from './application/pricing.application-service';
import { PRICING_CLOCK, PRICING_OPTIONS, type PricingOptions } from './application/pricing.options';
import { GetDisplayRateHandler } from './application/queries/get-display-rate.handler';
import { GetEffectivePriceHandler } from './application/queries/get-effective-price.handler';
import { PRICING_REPOSITORY } from './domain/repositories/pricing.repository.interface';
import { PricingController } from './http/pricing.controller';
import { PricingTypeOrmRepository } from './infrastructure/persistence/pricing.typeorm-repository';

/**
 * Needs a global `DataSource` (the API's DatabaseModule). Exports the application service only: no
 * repository, handler or table name leaves the module (module-architecture 7).
 */
@Module({
  imports: [PlatformModule],
  controllers: [PricingController],
  providers: [
    { provide: PRICING_REPOSITORY, useClass: PricingTypeOrmRepository },
    {
      provide: PRICING_OPTIONS,
      inject: [ConfigService],
      useFactory: (config: ConfigService): PricingOptions => ({ fxStaleAfterHours: config.getOrThrow<number>('FX_STALE_AFTER_HOURS') }),
    },
    { provide: PRICING_CLOCK, useValue: (): Date => new Date() },
    GetEffectivePriceHandler,
    GetDisplayRateHandler,
    PricingApplicationService,
  ],
  exports: [PricingApplicationService],
})
export class PricingModule {}
