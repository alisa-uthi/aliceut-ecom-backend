import { GetEffectivePriceHandler, GetEffectivePriceQuery } from './get-effective-price.handler';
import {
  CurrencyNotSupportedError,
  CurrencyScaleUnavailableError,
  NoActivePriceError,
  OfferNotFoundError,
} from '../../domain/errors/pricing-errors';
import type {
  CurrencyRecord,
  FxRateRecord,
  IPricingRepository,
  OfferPricingRecord,
} from '../../domain/repositories/pricing.repository.interface';
import type { LivePrice } from '../../domain/services/price-resolver';

const OFFER_ID = '019b0000-0000-7000-8000-000000000001';
const NOW = new Date('2026-03-15T12:00:00Z');

const CURRENCIES: CurrencyRecord[] = [
  { code: 'USD', minorUnitScale: 2, isSellerPriceAllowed: true },
  { code: 'THB', minorUnitScale: 2, isSellerPriceAllowed: true },
  { code: 'JPY', minorUnitScale: 0, isSellerPriceAllowed: true },
  { code: 'BHD', minorUnitScale: 3, isSellerPriceAllowed: false },
];

class FakeRepository implements IPricingRepository {
  offer: OfferPricingRecord | null = { offerId: OFFER_ID, status: 'ACTIVE', nativeCurrencyCode: 'USD' };
  currencies: CurrencyRecord[] = CURRENCIES;
  prices: LivePrice[] = [{ priceType: 'LIST', amount: '99.9900', startsAt: null, endsAt: null }];
  fx: FxRateRecord | null = { rate: '34.40000000', asOf: new Date('2026-03-15T06:00:00Z') };
  fxCalls: Array<[string, string]> = [];

  findOffer = jest.fn((): Promise<OfferPricingRecord | null> => Promise.resolve(this.offer));
  findCurrencies = jest.fn((codes: readonly string[]): Promise<CurrencyRecord[]> => Promise.resolve(this.currencies.filter((c) => codes.includes(c.code))));
  findLivePrices = jest.fn((): Promise<LivePrice[]> => Promise.resolve(this.prices));
  findLivePricesForOffers = jest.fn((): Promise<never[]> => Promise.reject(new Error('not used by this handler')));
  findFxRate = jest.fn((base: string, quote: string): Promise<FxRateRecord | null> => {
    this.fxCalls.push([base, quote]);
    return Promise.resolve(this.fx);
  });
  findFxRatesToQuote = jest.fn((): Promise<Map<string, FxRateRecord>> => Promise.reject(new Error('not used by this handler')));
  findOldestFxAsOf = jest.fn((): Promise<Date | null> => Promise.reject(new Error('not used by this handler')));
  findNewestFxAsOf = jest.fn((): Promise<Date | null> => Promise.reject(new Error('not used by this handler')));
  findStoredRates = jest.fn((): Promise<never[]> => Promise.resolve([]));
  replaceFxRates = jest.fn((): Promise<boolean> => Promise.reject(new Error('not used by this handler')));
}

function build(repo = new FakeRepository(), staleAfterHours = 24): { handler: GetEffectivePriceHandler; repo: FakeRepository } {
  return { handler: new GetEffectivePriceHandler(repo, { fxStaleAfterHours: staleAfterHours }, () => NOW), repo };
}
const run = (handler: GetEffectivePriceHandler, currency = 'USD', offerId = OFFER_ID): ReturnType<GetEffectivePriceHandler['execute']> =>
  handler.execute(new GetEffectivePriceQuery(offerId, currency));

describe('GetEffectivePriceHandler', () => {
  describe('the offer', () => {
    it('should answer OFFER_NOT_FOUND for an unknown offer', async () => {
      const { handler, repo } = build();
      repo.offer = null;

      await expect(run(handler)).rejects.toBeInstanceOf(OfferNotFoundError);
    });

    it.each(['INACTIVE', 'REMOVED', 'FLAGGED'])('should answer OFFER_NOT_FOUND for a %s offer', async (status) => {
      const { handler, repo } = build();
      repo.offer = { offerId: OFFER_ID, status, nativeCurrencyCode: 'USD' };

      await expect(run(handler)).rejects.toBeInstanceOf(OfferNotFoundError);
    });

    it('should answer OFFER_NOT_FOUND for a malformed id without querying the database', async () => {
      const { handler, repo } = build();

      await expect(run(handler, 'USD', 'not-a-uuid')).rejects.toBeInstanceOf(OfferNotFoundError);
      expect(repo.findOffer).not.toHaveBeenCalled();
    });
  });

  describe('the requested currency', () => {
    it('should answer CURRENCY_NOT_SUPPORTED for a currency with no row', async () => {
      const { handler } = build();

      await expect(run(handler, 'EUR')).rejects.toBeInstanceOf(CurrencyNotSupportedError);
    });

    it('should answer CURRENCY_NOT_SUPPORTED for a currency sellers may not price in', async () => {
      const { handler } = build();

      await expect(run(handler, 'BHD')).rejects.toBeInstanceOf(CurrencyNotSupportedError);
    });

    it('should check the offer before the currency, so an unknown offer is a 404 whatever the currency', async () => {
      const { handler, repo } = build();
      repo.offer = null;

      await expect(run(handler, 'EUR')).rejects.toBeInstanceOf(OfferNotFoundError);
    });

    it('should raise a server fault when the offer own currency has no pricing.currency row', async () => {
      const { handler, repo } = build();
      repo.currencies = CURRENCIES.filter((c) => c.code !== 'USD');

      await expect(run(handler, 'THB')).rejects.toBeInstanceOf(CurrencyScaleUnavailableError);
    });
  });

  describe('the price', () => {
    it('should answer NO_ACTIVE_PRICE when the offer has no live LIST row', async () => {
      const { handler, repo } = build();
      repo.prices = [];

      await expect(run(handler)).rejects.toBeInstanceOf(NoActivePriceError);
    });

    it('should return the LIST amount at the offer currency scale, as a string', async () => {
      const { handler } = build();

      await expect(run(handler)).resolves.toMatchObject({
        offerId: OFFER_ID,
        amount: '99.99',
        currency: 'USD',
        priceType: 'LIST',
        compareAtAmount: null,
        saleEndsAt: null,
      });
    });

    it('should return a live SALE with the LIST amount as compareAtAmount and the sale end', async () => {
      const { handler, repo } = build();
      repo.prices = [
        { priceType: 'LIST', amount: '119.9900', startsAt: null, endsAt: null },
        { priceType: 'SALE', amount: '99.9900', startsAt: new Date('2026-03-01T00:00:00Z'), endsAt: new Date('2026-04-01T00:00:00Z') },
      ];

      await expect(run(handler)).resolves.toMatchObject({
        priceType: 'SALE',
        amount: '99.99',
        compareAtAmount: '119.99',
        saleEndsAt: new Date('2026-04-01T00:00:00Z'),
      });
    });

    it('should render a zero-decimal currency without a fractional part', async () => {
      const { handler, repo } = build();
      repo.offer = { offerId: OFFER_ID, status: 'ACTIVE', nativeCurrencyCode: 'JPY' };
      repo.prices = [{ priceType: 'LIST', amount: '1000.0000', startsAt: null, endsAt: null }];

      await expect(run(handler, 'JPY')).resolves.toMatchObject({ amount: '1000', displayAmount: '1000', displayCurrency: 'JPY' });
    });

    it('should not let the requested currency choose the row: the same price comes back for any display currency', async () => {
      const { handler } = build();

      const usd = await run(handler, 'USD');
      const thb = await run(handler, 'THB');

      expect([thb.amount, thb.currency, thb.priceType]).toEqual([usd.amount, usd.currency, usd.priceType]);
    });
  });

  describe('the display-currency fields', () => {
    it('should echo the amount, with a null rate and fxStale false, when the display currency is the offer currency', async () => {
      const { handler, repo } = build();

      await expect(run(handler, 'USD')).resolves.toMatchObject({
        displayCurrency: 'USD',
        displayAmount: '99.99',
        fxRate: null,
        fxAsOf: null,
        fxStale: false,
      });
      expect(repo.findFxRate).not.toHaveBeenCalled();
    });

    it('should convert with the stored rate and round once to the display currency scale', async () => {
      const { handler, repo } = build();
      repo.prices = [{ priceType: 'LIST', amount: '99.9900', startsAt: null, endsAt: null }];

      const result = await run(handler, 'THB');

      expect(repo.fxCalls).toEqual([['USD', 'THB']]);
      expect(result).toMatchObject({
        displayCurrency: 'THB',
        displayAmount: '3439.66',
        fxRate: '34.40000000',
        fxAsOf: new Date('2026-03-15T06:00:00Z'),
        fxStale: false,
      });
    });

    it('should round half-up, not to even, at the display scale', async () => {
      const { handler, repo } = build();
      repo.prices = [{ priceType: 'LIST', amount: '1.0000', startsAt: null, endsAt: null }];
      repo.fx = { rate: '0.12500000', asOf: new Date('2026-03-15T06:00:00Z') };

      await expect(run(handler, 'THB')).resolves.toMatchObject({ displayAmount: '0.13' });
    });

    it('should convert to a zero-decimal display currency with no fractional digits', async () => {
      const { handler, repo } = build();
      repo.fx = { rate: '150.12345678', asOf: new Date('2026-03-15T06:00:00Z') };

      await expect(run(handler, 'JPY')).resolves.toMatchObject({ displayCurrency: 'JPY', displayAmount: '15011' });
    });

    it('should keep a stale rate, convert with it and mark it stale', async () => {
      const { handler, repo } = build();
      repo.fx = { rate: '34.40000000', asOf: new Date('2026-03-14T11:00:00Z') };

      await expect(run(handler, 'THB')).resolves.toMatchObject({ displayAmount: '3439.66', fxStale: true });
    });

    it('should not mark a rate stale at exactly the threshold', async () => {
      const { handler, repo } = build(undefined, 24);
      repo.fx = { rate: '34.40000000', asOf: new Date('2026-03-14T12:00:00Z') };

      await expect(run(handler, 'THB')).resolves.toMatchObject({ fxStale: false });
    });

    it('should honour a configured stale threshold', async () => {
      const { handler, repo } = build(undefined, 2);
      repo.fx = { rate: '34.40000000', asOf: new Date('2026-03-15T06:00:00Z') };

      await expect(run(handler, 'THB')).resolves.toMatchObject({ fxStale: true });
    });

    it('should return a null display amount, rate and as-of, and a null fxStale, when no FX row exists', async () => {
      const { handler, repo } = build();
      repo.fx = null;

      await expect(run(handler, 'THB')).resolves.toMatchObject({
        amount: '99.99',
        displayCurrency: 'THB',
        displayAmount: null,
        fxRate: null,
        fxAsOf: null,
        fxStale: null,
      });
    });

    it('should always carry all five display keys', async () => {
      const { handler, repo } = build();
      const keys = ['displayCurrency', 'displayAmount', 'fxRate', 'fxAsOf', 'fxStale'];

      for (const fx of [null, repo.fx]) {
        repo.fx = fx;
        for (const currency of ['USD', 'THB']) {
          expect(Object.keys(await run(handler, currency))).toEqual(expect.arrayContaining(keys));
        }
      }
    });
  });
});
