import type { DataSource } from 'typeorm';

import { InterimBuyerPreferenceReader, InterimSellerDirectory, InterimStockReader } from './interim-readers.module';

const SELLER = '019b0000-0000-7000-8000-0000000000a1';
const OFFER = '019b0000-0000-7000-8000-0000000000b1';
const ds = (rows: unknown[]): { dataSource: DataSource; query: jest.Mock } => {
  const query = jest.fn().mockResolvedValue(rows);
  return { dataSource: { query } as unknown as DataSource, query };
};

describe('InterimSellerDirectory', () => {
  it('should filter on APPROVED and ACTIVE in SQL and map the business name', async () => {
    const { dataSource, query } = ds([{ id: SELLER, business_name: 'Acme' }]);

    await expect(new InterimSellerDirectory(dataSource).findEligibleSellers([SELLER])).resolves.toEqual([{ sellerId: SELLER, businessName: 'Acme' }]);
    expect(String(query.mock.calls[0]?.[0])).toContain("kyc_status = 'APPROVED' AND suspension_status = 'ACTIVE'");
    expect(query.mock.calls[0]?.[1]).toEqual([[SELLER]]);
  });

  it('should not query for an empty list', async () => {
    const { dataSource, query } = ds([]);

    await expect(new InterimSellerDirectory(dataSource).findEligibleSellers([])).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('InterimStockReader', () => {
  it('should return on_hand - reserved per offer that has a row', async () => {
    const { dataSource, query } = ds([{ offer_id: OFFER, available_qty: 7 }]);

    await expect(new InterimStockReader(dataSource).getAvailableQuantities([OFFER])).resolves.toEqual(new Map([[OFFER, 7]]));
    expect(query.mock.calls[0]?.[1]).toEqual([[OFFER]]);
  });

  it('should not query for an empty list', async () => {
    const { dataSource, query } = ds([]);

    await expect(new InterimStockReader(dataSource).getAvailableQuantities([])).resolves.toEqual(new Map());
    expect(query).not.toHaveBeenCalled();
  });
});

describe('InterimBuyerPreferenceReader', () => {
  it('should read preferred_currency of the user by bound id', async () => {
    const { dataSource, query } = ds([{ preferred_currency: 'THB' }]);

    await expect(new InterimBuyerPreferenceReader(dataSource).getPreferredCurrency(SELLER)).resolves.toBe('THB');
    expect(String(query.mock.calls[0]?.[0])).toContain('preferred_currency');
    expect(query.mock.calls[0]?.[1]).toEqual([SELLER]);
  });

  it('should answer null for the Auto setting and for an unknown user', async () => {
    await expect(new InterimBuyerPreferenceReader(ds([{ preferred_currency: null }]).dataSource).getPreferredCurrency(SELLER)).resolves.toBeNull();
    await expect(new InterimBuyerPreferenceReader(ds([]).dataSource).getPreferredCurrency(SELLER)).resolves.toBeNull();
  });
});
