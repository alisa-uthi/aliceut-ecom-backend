import { Inject, Injectable } from '@nestjs/common';
import Decimal from 'decimal.js';

import { isUuid, Money } from '@lib/shared';

import { PRICING_CLOCK, PRICING_OPTIONS, type PricingClock, type PricingOptions } from '../../config/pricing.options';
import { CurrencyNotSupportedError, CurrencyScaleUnavailableError, NoActivePriceError, OfferNotFoundError } from '../../domain/errors/pricing-errors';
import { PRICING_REPOSITORY, type IPricingRepository } from '../../domain/repositories/pricing.repository.interface';
import { resolveEffectivePrice } from '../../domain/services/price-resolver';
import type { PriceType } from '../../domain/value-objects/price-type';

export class GetEffectivePriceQuery {
  constructor(
    public readonly offerId: string,
    /** The buyer's requested display currency. It never chooses the price row. */
    public readonly currency: string,
  ) {}
}

/**
 * The display-currency fields of every response that renders an amount in a currency other than the
 * offer's (api-design/pricing.md "Display-currency Fields"). All five keys are always present.
 */
export interface FxDisplay {
  displayCurrency: string;
  displayAmount: string | null;
  fxRate: string | null;
  fxAsOf: Date | null;
  fxStale: boolean | null;
}

export interface EffectivePrice extends FxDisplay {
  offerId: string;
  amount: string;
  currency: string;
  priceType: PriceType;
  compareAtAmount: string | null;
  saleEndsAt: Date | null;
}

const MS_PER_HOUR = 3_600_000;

/**
 * GET /pricing/offers/:offerId/effective-price. Reads only: it writes no row and emits no event.
 * Amounts stay decimal strings and Money until the single rounding at render time (ADR-0008).
 */
@Injectable()
export class GetEffectivePriceHandler {
  constructor(
    @Inject(PRICING_REPOSITORY) private readonly repository: IPricingRepository,
    @Inject(PRICING_OPTIONS) private readonly options: PricingOptions,
    @Inject(PRICING_CLOCK) private readonly clock: PricingClock,
  ) {}

  async execute(query: GetEffectivePriceQuery): Promise<EffectivePrice> {
    // A malformed id can match nothing, and Postgres would answer it with a syntax error (a 500).
    const offer = isUuid(query.offerId) ? await this.repository.findOffer(query.offerId) : null;
    if (offer === null || offer.status !== 'ACTIVE') {
      throw new OfferNotFoundError(query.offerId);
    }

    const currencies = await this.repository.findCurrencies([offer.nativeCurrencyCode, query.currency]);
    const requested = currencies.find((c) => c.code === query.currency);
    if (requested === undefined || !requested.isSellerPriceAllowed) {
      throw new CurrencyNotSupportedError(query.currency);
    }
    const native = currencies.find((c) => c.code === offer.nativeCurrencyCode);
    if (native === undefined) {
      throw new CurrencyScaleUnavailableError(offer.nativeCurrencyCode);
    }

    const now = this.clock();
    const resolved = resolveEffectivePrice(await this.repository.findLivePrices(offer.offerId), now);
    if (resolved === null) {
      throw new NoActivePriceError(offer.offerId);
    }

    const price = Money.of(resolved.amount, native.code);
    const compareAt = resolved.compareAtAmount === null ? null : Money.of(resolved.compareAtAmount, native.code);

    return {
      offerId: offer.offerId,
      amount: price.toWire(native.minorUnitScale),
      currency: native.code,
      priceType: resolved.priceType,
      compareAtAmount: compareAt === null ? null : compareAt.toWire(native.minorUnitScale),
      saleEndsAt: resolved.saleEndsAt,
      ...(await this.display(price, native.minorUnitScale, requested.code, requested.minorUnitScale, now)),
    };
  }

  private async display(price: Money, nativeScale: number, displayCurrency: string, displayScale: number, now: Date): Promise<FxDisplay> {
    // Same currency: echo the amount. fxRate is null, never "1.00000000", which would imply a stored rate.
    if (displayCurrency === price.currency) {
      return { displayCurrency, displayAmount: price.toWire(nativeScale), fxRate: null, fxAsOf: null, fxStale: false };
    }

    const fx = await this.repository.findFxRate(price.currency, displayCurrency);
    if (fx === null) {
      return { displayCurrency, displayAmount: null, fxRate: null, fxAsOf: null, fxStale: null };
    }

    // Converted once, rounded once with the display currency's scale. Display only: never persisted or charged.
    const converted = price.multiply(fx.rate);
    const staleAfterMs = this.options.fxStaleAfterHours * MS_PER_HOUR;
    return {
      displayCurrency,
      displayAmount: Money.of(converted.amount, displayCurrency).toWire(displayScale),
      fxRate: new Decimal(fx.rate).toFixed(8),
      fxAsOf: fx.asOf,
      fxStale: now.getTime() - fx.asOf.getTime() > staleAfterMs,
    };
  }
}
