import { Inject, Injectable } from '@nestjs/common';

import type { OfferPrice, OfferPriceReader } from '@lib/contracts';

import { PRICING_CLOCK, type PricingClock } from '../../config/pricing.options';
import { PRICING_REPOSITORY, type IPricingRepository } from '../../domain/repositories/pricing.repository.interface';
import { resolveEffectivePrice, type LivePrice } from '../../domain/services/price-resolver';

/**
 * Adapter that lets catalog read the effective price of many offers through the `libs/contracts` port.
 * It reuses the one resolution rule (SALE inside its window, else LIST) of the effective-price endpoint.
 */
@Injectable()
export class OfferPriceService implements OfferPriceReader {
  constructor(
    @Inject(PRICING_REPOSITORY) private readonly repository: IPricingRepository,
    @Inject(PRICING_CLOCK) private readonly clock: PricingClock,
  ) {}

  async getCurrencyScales(codes: readonly string[]): Promise<Map<string, number>> {
    const rows = codes.length === 0 ? [] : await this.repository.findCurrencies(codes);
    return new Map(rows.map((c) => [c.code, c.minorUnitScale]));
  }

  async getOfferPrices(offerIds: readonly string[]): Promise<Map<string, OfferPrice>> {
    const rows = await this.repository.findLivePricesForOffers(offerIds);
    const byOffer = new Map<string, LivePrice[]>();
    for (const { offerId, ...price } of rows) {
      byOffer.set(offerId, [...(byOffer.get(offerId) ?? []), price]);
    }
    const now = this.clock();
    const out = new Map<string, OfferPrice>();
    for (const [offerId, prices] of byOffer) {
      const resolved = resolveEffectivePrice(prices, now);
      if (resolved !== null) {
        out.set(offerId, { offerId, priceType: resolved.priceType, amount: resolved.amount, compareAtAmount: resolved.compareAtAmount, saleEndsAt: resolved.saleEndsAt });
      }
    }
    return out;
  }
}
