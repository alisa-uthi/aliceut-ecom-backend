import { Injectable } from '@nestjs/common';

import { GetDisplayRateHandler, GetDisplayRateQuery, type DisplayRate } from './queries/get-display-rate.handler';
import { GetEffectivePriceHandler, GetEffectivePriceQuery, type EffectivePrice } from './queries/get-effective-price.handler';

/**
 * The only way another module reaches pricing (module-architecture 7): the facade dispatches to the
 * handlers and exposes no repository, entity or table.
 */
@Injectable()
export class PricingApplicationService {
  constructor(
    private readonly getEffectivePriceHandler: GetEffectivePriceHandler,
    private readonly getDisplayRateHandler: GetDisplayRateHandler,
  ) {}

  getEffectivePrice(offerId: string, currency: string): Promise<EffectivePrice> {
    return this.getEffectivePriceHandler.execute(new GetEffectivePriceQuery(offerId, currency));
  }

  /** Scales and rate fields for one native to display pair, for callers that already hold the amounts. */
  getDisplayRate(nativeCurrency: string, displayCurrency: string): Promise<DisplayRate> {
    return this.getDisplayRateHandler.execute(new GetDisplayRateQuery(nativeCurrency, displayCurrency));
  }
}
