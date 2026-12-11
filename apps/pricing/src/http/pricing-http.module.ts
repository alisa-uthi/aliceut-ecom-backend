import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PRICING_DISPLAY_RATE_READER, PRICING_OFFER_PRICE_READER } from '@lib/contracts';
import { PlatformModule } from '@lib/platform';

import { DisplayRateService } from './display-rate/display-rate.service';
import { GetDisplayRateHandler } from './display-rate/get-display-rate.handler';
import { GetEffectivePriceHandler } from './effective-price/get-effective-price.handler';
import { PricingController } from './effective-price/pricing.controller';
import { OfferPriceService } from './offer-price/offer-price.service';
import { PRICING_CLOCK, PRICING_OPTIONS, type PricingOptions } from '../config/pricing.options';
import { PRICING_REPOSITORY } from '../domain/repositories/pricing.repository.interface';
import { PricingTypeOrmRepository } from '../persistence/pricing.typeorm-repository';

/**
 * The only thing `apps/api` imports from pricing. Needs a global `DataSource` (the API's DatabaseModule).
 * Exports the display-rate and offer-price reader tokens of `libs/contracts`: no repository, handler or table name leaves the app.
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
    DisplayRateService,
    { provide: PRICING_DISPLAY_RATE_READER, useExisting: DisplayRateService },
    OfferPriceService,
    { provide: PRICING_OFFER_PRICE_READER, useExisting: OfferPriceService },
  ],
  exports: [PRICING_DISPLAY_RATE_READER, PRICING_OFFER_PRICE_READER],
})
export class PricingHttpModule {}
