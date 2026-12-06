import { GetDisplayRateHandler, GetDisplayRateQuery } from './get-display-rate.handler';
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
