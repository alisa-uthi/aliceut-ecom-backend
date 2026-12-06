import { Inject, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import { CurrencyNotSupportedError, CurrencyScaleUnavailableError } from '../../domain/errors/pricing-errors';
import { PRICING_REPOSITORY, type IPricingRepository } from '../../domain/repositories/pricing.repository.interface';
import { PRICING_CLOCK, PRICING_OPTIONS, type PricingClock, type PricingOptions } from '../pricing.options';

export class GetDisplayRateQuery {
  constructor(
    public readonly nativeCurrency: string,
    public readonly displayCurrency: string,
  ) {}
}

/**
 * What a list endpoint needs to render display prices it already holds (api-design/pricing.md
 * "Display-currency Fields"): both minor-unit scales and the rate fields, without an offer lookup.
 */
export interface DisplayRate {
  nativeScale: number;
  displayScale: number;
  fxRate: string | null;
  fxAsOf: Date | null;
  fxStale: boolean | null;
}

const MS_PER_HOUR = 3_600_000;

@Injectable()
export class GetDisplayRateHandler {
  constructor(
    @Inject(PRICING_REPOSITORY) private readonly repository: IPricingRepository,
    @Inject(PRICING_OPTIONS) private readonly options: PricingOptions,
    @Inject(PRICING_CLOCK) private readonly clock: PricingClock,
  ) {}

  async execute(query: GetDisplayRateQuery): Promise<DisplayRate> {
    const currencies = await this.repository.findCurrencies([query.nativeCurrency, query.displayCurrency]);
    const native = currencies.find((c) => c.code === query.nativeCurrency);
    const display = currencies.find((c) => c.code === query.displayCurrency);
    // The requested currency is checked first: a currency sellers cannot price in is a client error
    // (422, as on effective-price) even when it is also the native one. A missing native row is a
    // server fault: an indexed offer always has one.
    if (display === undefined || !display.isSellerPriceAllowed) {
      throw new CurrencyNotSupportedError(query.displayCurrency);
    }
    if (native === undefined) {
      throw new CurrencyScaleUnavailableError(query.nativeCurrency);
    }
    const scales = { nativeScale: native.minorUnitScale, displayScale: display.minorUnitScale };

    // Same currency: no stored rate exists, so fxRate is null and never "1.00000000".
    if (query.nativeCurrency === query.displayCurrency) {
      return { ...scales, fxRate: null, fxAsOf: null, fxStale: false };
    }
    const fx = await this.repository.findFxRate(query.nativeCurrency, query.displayCurrency);
    if (fx === null) {
      return { ...scales, fxRate: null, fxAsOf: null, fxStale: null };
    }
    const staleAfterMs = this.options.fxStaleAfterHours * MS_PER_HOUR;
    return {
      ...scales,
      fxRate: new Decimal(fx.rate).toFixed(8),
      fxAsOf: fx.asOf,
      fxStale: this.clock().getTime() - fx.asOf.getTime() > staleAfterMs,
    };
  }
}
