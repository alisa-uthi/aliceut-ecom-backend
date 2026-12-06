import { Injectable } from '@nestjs/common';

import { GetEffectivePriceHandler, GetEffectivePriceQuery, type EffectivePrice } from './queries/get-effective-price.handler';

/**
 * The only way another module reaches pricing (module-architecture 7): the facade dispatches to the
 * handlers and exposes no repository, entity or table.
 */
@Injectable()
export class PricingApplicationService {
  constructor(private readonly getEffectivePriceHandler: GetEffectivePriceHandler) {}

  getEffectivePrice(offerId: string, currency: string): Promise<EffectivePrice> {
    return this.getEffectivePriceHandler.execute(new GetEffectivePriceQuery(offerId, currency));
  }
}
