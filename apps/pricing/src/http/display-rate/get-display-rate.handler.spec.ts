import { GetDisplayRateHandler, GetDisplayRateQuery, GetDisplayRatesQuery } from './get-display-rate.handler';
import { CurrencyNotSupportedError, CurrencyScaleUnavailableError } from '../../domain/errors/pricing-errors';
import type { CurrencyRecord, FxRateRecord, IPricingRepository } from '../../domain/repositories/pricing.repository.interface';

const NOW = new Date('2026-03-15T12:00:00Z');

const CURRENCIES: CurrencyRecord[] = [
  { code: 'USD', minorUnitScale: 2, isSellerPriceAllowed: true },
  { code: 'THB', minorUnitScale: 2, isSellerPriceAllowed: true },
  { code: 'JPY', minorUnitScale: 0, isSellerPriceAllowed: true },
  { code: 'BHD', minorUnitScale: 3, isSellerPriceAllowed: false },
];

function build(fx: FxRateRecord | null, currencies = CURRENCIES, staleAfterHours = 24) {
  const findFxRate = jest.fn((): Promise<FxRateRecord | null> => Promise.resolve(fx));
  const repository = {
    findCurrencies: jest.fn((codes: readonly string[]) => Promise.resolve(currencies.filter((c) => codes.includes(c.code)))),
    findFxRate,
  } as unknown as IPricingRepository;
  return { handler: new GetDisplayRateHandler(repository, { fxStaleAfterHours: staleAfterHours }, () => NOW), findFxRate };
}

const run = (handler: GetDisplayRateHandler, native: string, display: string) => handler.execute(new GetDisplayRateQuery(native, display));

describe('GetDisplayRateHandler', () => {
  it('should echo the same currency with a null rate and not read fx_rate', async () => {
    const { handler, findFxRate } = build(null);

    await expect(run(handler, 'USD', 'USD')).resolves.toEqual({ nativeScale: 2, displayScale: 2, fxRate: null, fxAsOf: null, fxStale: false });
    expect(findFxRate).not.toHaveBeenCalled();
  });

  it('should return the stored rate at eight places with both scales', async () => {
    const asOf = new Date('2026-03-15T06:00:00Z');
    const { handler } = build({ rate: '150', asOf });

    await expect(run(handler, 'USD', 'JPY')).resolves.toEqual({ nativeScale: 2, displayScale: 0, fxRate: '150.00000000', fxAsOf: asOf, fxStale: false });
  });

  it('should flag a rate older than the threshold as stale and still return it', async () => {
    const asOf = new Date('2026-03-14T11:00:00Z');
    const { handler } = build({ rate: '34.4', asOf });

    await expect(run(handler, 'USD', 'THB')).resolves.toMatchObject({ fxRate: '34.40000000', fxStale: true });
  });

  it('should not flag a rate exactly at the threshold', async () => {
    const { handler } = build({ rate: '34.4', asOf: new Date('2026-03-14T12:00:00Z') });

    await expect(run(handler, 'USD', 'THB')).resolves.toMatchObject({ fxStale: false });
  });

  it('should return null rate fields, and a null stale flag, when the pair has no row', async () => {
    const { handler } = build(null);

    await expect(run(handler, 'USD', 'THB')).resolves.toEqual({ nativeScale: 2, displayScale: 2, fxRate: null, fxAsOf: null, fxStale: null });
  });

  it.each(['BHD', 'EUR'])('should answer a client error for the display currency %s that sellers cannot price in', async (code) => {
    const { handler } = build(null);

    await expect(run(handler, 'USD', code)).rejects.toBeInstanceOf(CurrencyNotSupportedError);
  });

  it.each(['EUR', 'BHD'])('should answer a client error when the unsupported currency %s is both native and display', async (code) => {
    const { handler } = build(null);

    await expect(run(handler, code, code)).rejects.toBeInstanceOf(CurrencyNotSupportedError);
  });

  it('should answer a server fault when the native currency has no reference row', async () => {
    const { handler } = build(null);

    await expect(run(handler, 'EUR', 'USD')).rejects.toBeInstanceOf(CurrencyScaleUnavailableError);
  });
});

describe('GetDisplayRateHandler.executeMany (batch)', () => {
  const T = new Date('2026-03-15T06:00:00Z');
  const OLD = new Date('2026-03-13T06:00:00Z');

  function buildMany(fx: Record<string, FxRateRecord>, currencies = CURRENCIES) {
    const findCurrencies = jest.fn((codes: readonly string[]) => Promise.resolve(currencies.filter((c) => codes.includes(c.code))));
    const findFxRatesToQuote = jest.fn((bases: readonly string[]) => Promise.resolve(new Map(Object.entries(fx).filter(([b]) => bases.includes(b)))));
    const findFxRate = jest.fn();
    const repository = { findCurrencies, findFxRatesToQuote, findFxRate } as unknown as IPricingRepository;
    return { handler: new GetDisplayRateHandler(repository, { fxStaleAfterHours: 24 }, () => NOW), findCurrencies, findFxRatesToQuote, findFxRate };
  }
  const many = (handler: GetDisplayRateHandler, natives: string[], display: string) => handler.executeMany(new GetDisplayRatesQuery(natives, display));

  it('should answer each pair exactly as the single call does, with one currency read and one fx read', async () => {
    const { handler, findCurrencies, findFxRatesToQuote, findFxRate } = buildMany({ USD: { rate: '34.4', asOf: T }, JPY: { rate: '0.23', asOf: OLD } });

    const result = await many(handler, ['USD', 'JPY', 'THB'], 'THB');

    expect(result.displayScale).toBe(2);
    expect(result.rates.get('USD')).toEqual({ nativeScale: 2, displayScale: 2, fxRate: '34.40000000', fxAsOf: T, fxStale: false });
    expect(result.rates.get('JPY')).toEqual({ nativeScale: 0, displayScale: 2, fxRate: '0.23000000', fxAsOf: OLD, fxStale: true });
    expect(result.rates.get('THB')).toEqual({ nativeScale: 2, displayScale: 2, fxRate: null, fxAsOf: null, fxStale: false });
    expect(findCurrencies).toHaveBeenCalledTimes(1);
    expect(findFxRatesToQuote).toHaveBeenCalledTimes(1);
    expect(findFxRatesToQuote.mock.calls[0]).toEqual([['USD', 'JPY'], 'THB']);
    expect(findFxRate).not.toHaveBeenCalled();
  });

  it('should return null fields and a null stale flag for a pair with no row', async () => {
    const { handler } = buildMany({});

    const result = await many(handler, ['USD'], 'THB');

    expect(result.rates.get('USD')).toEqual({ nativeScale: 2, displayScale: 2, fxRate: null, fxAsOf: null, fxStale: null });
  });

  it('should dedupe natives, and for no natives read the display scale only, with no fx read at all', async () => {
    const { handler, findCurrencies, findFxRatesToQuote } = buildMany({});

    const result = await many(handler, [], 'JPY');

    expect(result).toEqual({ displayScale: 0, rates: new Map() });
    expect(findCurrencies).toHaveBeenCalledTimes(1);
    expect(findFxRatesToQuote.mock.calls[0]).toEqual([[], 'JPY']);
    const dup = await many(handler, ['USD', 'USD'], 'JPY');
    expect(dup.rates.size).toBe(1);
  });

  it.each(['BHD', 'EUR'])('should answer a client error for the display currency %s that sellers cannot price in', async (code) => {
    const { handler } = buildMany({});

    await expect(many(handler, ['USD'], code)).rejects.toBeInstanceOf(CurrencyNotSupportedError);
  });

  it('should fail as a server fault for a native currency with no currency row', async () => {
    const { handler } = buildMany({});

    await expect(many(handler, ['XXX'], 'THB')).rejects.toBeInstanceOf(CurrencyScaleUnavailableError);
  });

  it('should still serve a native currency that sellers can no longer price in (BHD)', async () => {
    const { handler } = buildMany({ BHD: { rate: '90', asOf: T } });

    expect((await many(handler, ['BHD'], 'THB')).rates.get('BHD')).toMatchObject({ nativeScale: 3, fxRate: '90.00000000' });
  });
});
