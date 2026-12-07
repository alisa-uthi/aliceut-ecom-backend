import { Injectable, Optional } from '@nestjs/common';

import { RefreshFxRatesHandler, type RefreshFxRatesResult } from './commands/refresh-fx-rates.handler';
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
    /** Present only where the jobs module wires it; the API's PricingModule has no provider or metrics for it. */
    @Optional() private readonly refreshFxRatesHandler?: RefreshFxRatesHandler,
  ) {}

  getEffectivePrice(offerId: string, currency: string): Promise<EffectivePrice> {
    return this.getEffectivePriceHandler.execute(new GetEffectivePriceQuery(offerId, currency));
  }

  /** Scales and rate fields for one native to display pair, for callers that already hold the amounts. */
  getDisplayRate(nativeCurrency: string, displayCurrency: string): Promise<DisplayRate> {
    return this.getDisplayRateHandler.execute(new GetDisplayRateQuery(nativeCurrency, displayCurrency));
  }

  /** Fetch the USD quote, derive the twelve pairs, store them and queue the events (US-P-19). Never throws for a provider failure. */
  async refreshRates(): Promise<RefreshFxRatesResult> {
    if (this.refreshFxRatesHandler === undefined) {
      throw new Error('refreshRates is only available where PricingJobsModule is imported');
    }
    return this.refreshFxRatesHandler.execute();
  }

  /** The oldest stored FX `as_of` (null when none), also published to the gauges. For the boot-time decision. */
  async getOldestFxAsOf(): Promise<Date | null> {
    if (this.refreshFxRatesHandler === undefined) {
      throw new Error('getOldestFxAsOf is only available where PricingJobsModule is imported');
    }
    return this.refreshFxRatesHandler.oldestAsOf();
  }
}
