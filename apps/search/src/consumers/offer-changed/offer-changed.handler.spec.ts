import { handleOfferChanged, resolveEffectivePrice } from './offer-changed.handler';
import { envelopeOf, IDS, offerChanged } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';
import { SearchIndexingError } from '../../writer/search-indexing.error';

const NOW = new Date('2026-12-07T12:00:00.000Z');

describe('resolveEffectivePrice', () => {
  const list = { amount: '20.0000', price_type: 'LIST', starts_at: null, ends_at: null };

  it('should use the LIST row when no SALE row is live', () => {
    expect(resolveEffectivePrice([list], NOW)).toEqual({ amount: '20.0000', priceType: 'LIST', compareAtAmount: null });
  });

  it('should use a live SALE row and report the LIST amount as compare-at', () => {
    const sale = { amount: '15.0000', price_type: 'SALE', starts_at: '2026-12-01T00:00:00.000Z', ends_at: '2026-12-31T00:00:00.000Z' };
    expect(resolveEffectivePrice([list, sale], NOW)).toEqual({ amount: '15.0000', priceType: 'SALE', compareAtAmount: '20.0000' });
  });

  it.each([
    ['not started', '2026-12-08T00:00:00.000Z', null],
    ['already ended', null, '2026-12-07T12:00:00.000Z'],
  ])('should ignore a SALE row that has %s', (_label, startsAt, endsAt) => {
    const sale = { amount: '15.0000', price_type: 'SALE', starts_at: startsAt, ends_at: endsAt };
    expect(resolveEffectivePrice([list, sale], NOW).priceType).toBe('LIST');
  });

  it('should treat a SALE row that starts exactly now as live and one that ends exactly now as not live', () => {
    const startsNow = { amount: '15.0000', price_type: 'SALE', starts_at: '2026-12-07T12:00:00.000Z', ends_at: null };
    expect(resolveEffectivePrice([list, startsNow], NOW).priceType).toBe('SALE');
    const endsNow = { amount: '15.0000', price_type: 'SALE', starts_at: null, ends_at: '2026-12-07T12:00:00.000Z' };
    expect(resolveEffectivePrice([list, endsNow], NOW).priceType).toBe('LIST');
  });

  it.each([
    ['starts_at', 'not-a-date', null],
    ['ends_at', null, 'not-a-date'],
  ])('should dead-letter a SALE row with a malformed %s', (_name, startsAt, endsAt) => {
    const sale = { amount: '15.0000', price_type: 'SALE', starts_at: startsAt, ends_at: endsAt };
    expect(() => resolveEffectivePrice([list, sale], NOW)).toThrow(SearchIndexingError);
    expect(() => resolveEffectivePrice([list, sale], NOW)).toThrow(/unparseable/);
    const thrown = (() => {
      try {
        resolveEffectivePrice([list, sale], NOW);
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(thrown).toMatchObject({ retryable: false });
  });

  it('should dead-letter a payload with no LIST row', () => {
    expect(() => resolveEffectivePrice([], NOW)).toThrow(SearchIndexingError);
    expect(() => resolveEffectivePrice([], NOW)).toThrow(/no LIST price row/);
    try {
      resolveEffectivePrice([], NOW);
    } catch (error) {
      expect(error).toMatchObject({ retryable: false });
    }
  });
});

describe('handleOfferChanged', () => {
  it('should merge one entry built from the payload, with the native currency price filled in', async () => {
    const writer = new RecordingWriter();
    await handleOfferChanged(envelopeOf('offer.changed', offerChanged(), '2026-12-07T05:00:00.000Z'), writer, () => NOW);

    expect(writer.calls).toEqual([
      {
        method: 'mergeOffer',
        args: [
          IDS.product,
          {
            offer_id: IDS.offerA,
            seller_profile_id: IDS.sellerA,
            seller_name: 'Seller A',
            seller_active: true,
            status: 'ACTIVE',
            native_currency_code: 'USD',
            amount: '20.0000',
            price_type: 'LIST',
            compare_at_amount: null,
            display_prices: { USD: '20.0000', THB: '730.0000', JPY: '3000.0000', SGD: '27.0000' },
          },
          '2026-12-07T05:00:00.000Z',
        ],
      },
    ]);
  });

  it('should add the native currency to display_prices when the producer left it out, and drop unknown currencies', async () => {
    const writer = new RecordingWriter();
    const payload = offerChanged({ currency_code: 'THB', prices: [{ amount: '700.0000', price_type: 'LIST', starts_at: null, ends_at: null }], display_prices: { USD: '19.1800', EUR: '17.0000' } });
    await handleOfferChanged(envelopeOf('offer.changed', payload), writer, () => NOW);

    const entry = writer.calls[0]?.args[1] as { display_prices: Record<string, string> };
    expect(entry.display_prices).toEqual({ USD: '19.1800', THB: '700.0000' });
  });

  it.each(['INACTIVE', 'REMOVED', 'FLAGGED'])('should keep the entry and set its status when the offer status is %s', async (status) => {
    const writer = new RecordingWriter();
    await handleOfferChanged(envelopeOf('offer.changed', offerChanged({ status }), '2026-12-07T06:00:00.000Z'), writer, () => NOW);
    expect(writer.calls).toEqual([{ method: 'setOfferStatus', args: [IDS.product, IDS.offerA, status, '2026-12-07T06:00:00.000Z'] }]);
  });
});
