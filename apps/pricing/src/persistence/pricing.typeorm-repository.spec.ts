import type { DataSource } from 'typeorm';

import { PricingTypeOrmRepository } from './pricing.typeorm-repository';

const OFFER_ID = '019b0000-0000-7000-8000-000000000001';

function repositoryReturning(rows: unknown[]): { repository: PricingTypeOrmRepository; query: jest.Mock } {
  const query = jest.fn().mockResolvedValue(rows);
  return { repository: new PricingTypeOrmRepository({ query } as unknown as DataSource, { append: jest.fn() }), query };
}

/** The SQL is exercised against real Postgres in pricing.integration.spec.ts; these pin the row mapping and the bound parameters. */
describe('PricingTypeOrmRepository', () => {
  describe('findOffer', () => {
    it('should map the row and bind the id as a parameter, never into the SQL text', async () => {
      const { repository, query } = repositoryReturning([{ id: OFFER_ID, status: 'ACTIVE', native_currency_code: 'USD' }]);

      await expect(repository.findOffer(OFFER_ID)).resolves.toEqual({ offerId: OFFER_ID, status: 'ACTIVE', nativeCurrencyCode: 'USD' });
      expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM catalog.offer'), [OFFER_ID]);
      expect(String(query.mock.calls[0]?.[0])).not.toContain(OFFER_ID);
    });

    it('should return null when no row matches', async () => {
      const { repository } = repositoryReturning([]);

      await expect(repository.findOffer(OFFER_ID)).resolves.toBeNull();
    });
  });

  describe('findCurrencies', () => {
    it('should map every row and bind the codes as one array parameter', async () => {
      const { repository, query } = repositoryReturning([
        { code: 'USD', minor_unit_scale: 2, is_seller_price_allowed: true },
        { code: 'JPY', minor_unit_scale: 0, is_seller_price_allowed: true },
      ]);

      await expect(repository.findCurrencies(['USD', 'JPY'])).resolves.toEqual([
        { code: 'USD', minorUnitScale: 2, isSellerPriceAllowed: true },
        { code: 'JPY', minorUnitScale: 0, isSellerPriceAllowed: true },
      ]);
      expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM pricing.currency'), [['USD', 'JPY']]);
    });

    it('should serve a repeated read from the cache and share one query', async () => {
      const { repository, query } = repositoryReturning([{ code: 'USD', minor_unit_scale: 2, is_seller_price_allowed: true }]);

      await Promise.all([repository.findCurrencies(['USD', 'THB']), repository.findCurrencies(['THB', 'USD'])]);
      await repository.findCurrencies(['USD', 'THB']);

      expect(query).toHaveBeenCalledTimes(1);
    });

    it('should not cache a failed read', async () => {
      const query = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue([]);
      const repository = new PricingTypeOrmRepository({ query } as unknown as DataSource, { append: jest.fn() });

      await expect(repository.findCurrencies(['USD'])).rejects.toThrow('down');
      await new Promise((r) => setImmediate(r));
      await expect(repository.findCurrencies(['USD'])).resolves.toEqual([]);
      expect(query).toHaveBeenCalledTimes(2);
    });

    it('should return an empty list when no code exists', async () => {
      const { repository } = repositoryReturning([]);

      await expect(repository.findCurrencies(['EUR'])).resolves.toEqual([]);
    });
  });

  describe('findLivePrices', () => {
    it('should map the rows, keep NUMERIC as a string, and only ask for live rows', async () => {
      const starts = new Date('2026-03-01T00:00:00Z');
      const ends = new Date('2026-04-01T00:00:00Z');
      const { repository, query } = repositoryReturning([
        { price_type: 'LIST', amount: '119.9900', starts_at: null, ends_at: null },
        { price_type: 'SALE', amount: '99.9900', starts_at: starts, ends_at: ends },
      ]);

      await expect(repository.findLivePrices(OFFER_ID)).resolves.toEqual([
        { priceType: 'LIST', amount: '119.9900', startsAt: null, endsAt: null },
        { priceType: 'SALE', amount: '99.9900', startsAt: starts, endsAt: ends },
      ]);
      expect(String(query.mock.calls[0]?.[0])).toContain('inactive_at IS NULL');
      expect(query.mock.calls[0]?.[1]).toEqual([OFFER_ID]);
    });
  });

  describe('findLivePricesForOffers', () => {
    it('should map the rows with their offer id, bind the ids as one array, and only ask for live rows', async () => {
      const { repository, query } = repositoryReturning([{ offer_id: OFFER_ID, price_type: 'LIST', amount: '9.9900', starts_at: null, ends_at: null }]);

      await expect(repository.findLivePricesForOffers([OFFER_ID])).resolves.toEqual([{ offerId: OFFER_ID, priceType: 'LIST', amount: '9.9900', startsAt: null, endsAt: null }]);
      expect(String(query.mock.calls[0]?.[0])).toContain('inactive_at IS NULL');
      expect(query.mock.calls[0]?.[1]).toEqual([[OFFER_ID]]);
    });

    it('should not query at all for an empty list', async () => {
      const { repository, query } = repositoryReturning([]);

      await expect(repository.findLivePricesForOffers([])).resolves.toEqual([]);
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe('findFxRatesToQuote', () => {
    it('should read every base for one quote in ONE query, keyed by base', async () => {
      const asOf = new Date();
      const { repository, query } = repositoryReturning([{ base_currency_code: 'USD', rate: '34.4', as_of: asOf }]);

      await expect(repository.findFxRatesToQuote(['USD', 'JPY'], 'THB')).resolves.toEqual(new Map([['USD', { rate: '34.4', asOf }]]));
      expect(query).toHaveBeenCalledTimes(1);
      expect(String(query.mock.calls[0]?.[0])).toContain('base_currency_code = ANY($1::char(3)[]) AND quote_currency_code = $2');
      expect(query.mock.calls[0]?.[1]).toEqual([['USD', 'JPY'], 'THB']);
    });

    it('should not query for no bases', async () => {
      const { repository, query } = repositoryReturning([]);

      await expect(repository.findFxRatesToQuote([], 'THB')).resolves.toEqual(new Map());
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe('findFxRate', () => {
    it('should map the single row and bind base and quote as parameters', async () => {
      const asOf = new Date('2026-03-15T06:00:00Z');
      const { repository, query } = repositoryReturning([{ rate: '34.40000000', as_of: asOf }]);

      await expect(repository.findFxRate('USD', 'THB')).resolves.toEqual({ rate: '34.40000000', asOf });
      expect(query.mock.calls[0]?.[1]).toEqual(['USD', 'THB']);
    });

    it('should return null when the pair has no row', async () => {
      const { repository } = repositoryReturning([]);

      await expect(repository.findFxRate('SGD', 'THB')).resolves.toBeNull();
    });
  });

  describe('FX refresh persistence', () => {
    it('should read the oldest and newest as_of, null for an empty table', async () => {
      const d = new Date('2026-12-07T00:00:01Z');
      await expect(repositoryReturning([{ as_of: d }]).repository.findOldestFxAsOf()).resolves.toBe(d);
      await expect(repositoryReturning([{ as_of: d }]).repository.findNewestFxAsOf()).resolves.toBe(d);
      await expect(repositoryReturning([{ as_of: null }]).repository.findNewestFxAsOf()).resolves.toBeNull();
      await expect(repositoryReturning([]).repository.findOldestFxAsOf()).resolves.toBeNull();
    });

    it('should read the stored USD-based rates as write records', async () => {
      const { repository } = repositoryReturning([{ base_currency_code: 'USD', quote_currency_code: 'THB', rate: '33.99427900' }]);

      await expect(repository.findStoredRates()).resolves.toEqual([{ base: 'USD', quote: 'THB', rate: '33.99427900' }]);
    });

    function transactional(stored: Date | null) {
      const manager = {
        query: jest.fn<Promise<unknown>, [string, unknown[]?]>((sql) => Promise.resolve(sql.includes('MAX(as_of)') ? [{ as_of: stored }] : [])),
      };
      const transaction = jest.fn((fn: (m: unknown) => Promise<boolean>) => fn(manager));
      const append = jest.fn().mockResolvedValue(undefined);
      const repository = new PricingTypeOrmRepository({ transaction } as unknown as DataSource, { append });
      return { manager, append, repository };
    }
    const asOf = new Date('2026-12-07T00:00:01Z');
    const event = { aggregateType: 'fx_rate', aggregateId: 'x', topic: 't', eventType: 't', eventVersion: 1, payload: {} };
    const pair = { base: 'USD', quote: 'THB', rate: '33.99427900' };

    it('should lock, recheck, upsert every pair with bound parameters and append each event with the transaction manager', async () => {
      const { manager, append, repository } = transactional(null);

      await expect(repository.replaceFxRates([pair], asOf, 'p', [event])).resolves.toBe(true);

      const sqls = manager.query.mock.calls.map((c) => c[0]);
      expect(sqls[0]).toContain('pg_advisory_xact_lock');
      expect(sqls[1]).toContain('MAX(as_of)');
      const upsert = manager.query.mock.calls[2]!;
      expect(upsert[0]).toContain('ON CONFLICT (base_currency_code, quote_currency_code) DO UPDATE');
      expect(upsert[0]).toContain('WHERE pricing.fx_rate.as_of < EXCLUDED.as_of');
      expect(upsert[0]).not.toMatch(/SET[^)]*created_at/);
      expect(upsert[1]).toEqual(['USD', 'THB', '33.99427900', asOf, 'p']);
      expect(append).toHaveBeenCalledWith(event, manager);
    });

    it.each([['equal', asOf], ['newer', new Date('2026-12-08T00:00:00Z')]])('should write nothing and return false when the stored as_of is %s', async (_n, stored) => {
      const { manager, append, repository } = transactional(stored);

      await expect(repository.replaceFxRates([pair], asOf, 'p', [event])).resolves.toBe(false);

      expect(manager.query).toHaveBeenCalledTimes(2);
      expect(append).not.toHaveBeenCalled();
    });
  });
});
