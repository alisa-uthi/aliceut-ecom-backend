import { OfferPriceService } from './offer-price.service';
import type { IPricingRepository, OfferLivePrice } from '../../domain/repositories/pricing.repository.interface';

const NOW = new Date('2026-03-15T12:00:00Z');
const A = '019b0000-0000-7000-8000-00000000000a';
const B = '019b0000-0000-7000-8000-00000000000b';
const C = '019b0000-0000-7000-8000-00000000000c';

function build(rows: OfferLivePrice[]): { service: OfferPriceService; find: jest.Mock; currencies: jest.Mock } {
  const find = jest.fn().mockResolvedValue(rows);
  const currencies = jest.fn().mockResolvedValue([
    { code: 'USD', minorUnitScale: 2, isSellerPriceAllowed: true },
    { code: 'XXX', minorUnitScale: 3, isSellerPriceAllowed: false },
  ]);
  return { service: new OfferPriceService({ findLivePricesForOffers: find, findCurrencies: currencies } as unknown as IPricingRepository, () => NOW), find, currencies };
}

describe('OfferPriceService', () => {
  it('should resolve each offer on its own: a live SALE wins with the LIST as compareAt, otherwise LIST', async () => {
    const { service, find } = build([
      { offerId: A, priceType: 'LIST', amount: '119.9900', startsAt: null, endsAt: null },
      { offerId: A, priceType: 'SALE', amount: '99.9900', startsAt: new Date('2026-03-01T00:00:00Z'), endsAt: new Date('2026-04-01T00:00:00Z') },
      { offerId: B, priceType: 'LIST', amount: '10.0000', startsAt: null, endsAt: null },
      { offerId: B, priceType: 'SALE', amount: '5.0000', startsAt: new Date('2026-05-01T00:00:00Z'), endsAt: new Date('2026-06-01T00:00:00Z') },
    ]);

    const prices = await service.getOfferPrices([A, B]);

    expect(find).toHaveBeenCalledWith([A, B]);
    expect(prices.get(A)).toEqual({ offerId: A, priceType: 'SALE', amount: '99.9900', compareAtAmount: '119.9900', saleEndsAt: new Date('2026-04-01T00:00:00Z') });
    expect(prices.get(B)).toEqual({ offerId: B, priceType: 'LIST', amount: '10.0000', compareAtAmount: null, saleEndsAt: null });
  });

  it('should leave out an offer that has no live LIST row, and one that has no row at all', async () => {
    const { service } = build([{ offerId: A, priceType: 'SALE', amount: '5.0000', startsAt: new Date('2026-03-01T00:00:00Z'), endsAt: new Date('2026-04-01T00:00:00Z') }]);

    const prices = await service.getOfferPrices([A, C]);

    expect(prices.size).toBe(0);
  });

  describe('getCurrencyScales', () => {
    it('should return the scale of every known currency, including one sellers may no longer price in', async () => {
      const { service, currencies } = build([]);

      const scales = await service.getCurrencyScales(['USD', 'XXX', 'ZZZ']);

      expect(currencies).toHaveBeenCalledWith(['USD', 'XXX', 'ZZZ']);
      expect(scales).toEqual(new Map([['USD', 2], ['XXX', 3]]));
    });

    it('should not query for an empty list', async () => {
      const { service, currencies } = build([]);

      await expect(service.getCurrencyScales([])).resolves.toEqual(new Map());
      expect(currencies).not.toHaveBeenCalled();
    });
  });
});
