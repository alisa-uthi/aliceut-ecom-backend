import { OfferSummaryService } from './offer-summary.service';
import type { ICatalogRepository, OfferSummaryRecord } from '../../domain/repositories/catalog.repository.interface';

const OFFER = '019b0000-0000-7000-8000-000000000041';
const record = (over: Partial<OfferSummaryRecord> = {}): OfferSummaryRecord => ({
  id: OFFER,
  sellerProfileId: '019b0000-0000-7000-8000-000000000031',
  nativeCurrencyCode: 'USD',
  status: 'ACTIVE',
  productTitle: 'Headphones',
  productStatus: 'ACTIVE',
  variantAttributes: { variantLabel: 'Black / M' },
  ...over,
});
const build = (rows: OfferSummaryRecord[]): { service: OfferSummaryService; find: jest.Mock } => {
  const find = jest.fn().mockResolvedValue(rows);
  return { service: new OfferSummaryService({ findOfferSummaries: find } as unknown as ICatalogRepository), find };
};

describe('OfferSummaryService', () => {
  it('should map an offer with its title and variant label, keyed by offer id', async () => {
    const { service, find } = build([record()]);

    const result = await service.findOffers([OFFER]);

    expect(find).toHaveBeenCalledWith([OFFER]);
    expect(result.get(OFFER)).toEqual({
      offerId: OFFER,
      sellerProfileId: '019b0000-0000-7000-8000-000000000031',
      nativeCurrencyCode: 'USD',
      status: 'ACTIVE',
      productTitle: 'Headphones',
      variantLabel: 'Black / M',
    });
  });

  it.each(['INACTIVE', 'FLAGGED', 'REMOVED'])('should keep the %s offer status when the product is active', async (status) => {
    const { service } = build([record({ status })]);

    expect((await service.findOffers([OFFER])).get(OFFER)?.status).toBe(status);
  });

  it('should report an offer of a REMOVED product as REMOVED even when the offer row is ACTIVE', async () => {
    const { service } = build([record({ productStatus: 'REMOVED' })]);

    expect((await service.findOffers([OFFER])).get(OFFER)?.status).toBe('REMOVED');
  });

  it('should leave an unknown id out and give a null label when the variant has none', async () => {
    const { service } = build([record({ variantAttributes: null })]);

    const result = await service.findOffers([OFFER, 'unknown']);

    expect(result.has('unknown')).toBe(false);
    expect(result.get(OFFER)?.variantLabel).toBeNull();
  });
});
