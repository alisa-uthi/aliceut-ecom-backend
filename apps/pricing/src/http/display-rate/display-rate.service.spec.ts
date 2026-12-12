import { DisplayRateService } from './display-rate.service';
import type { GetDisplayRateHandler } from './get-display-rate.handler';

describe('DisplayRateService', () => {
  it('should delegate to the display-rate handler with the native and display currency', async () => {
    const rate = { nativeScale: 2, displayScale: 2, fxRate: null, fxAsOf: null, fxStale: false };
    const execute = jest.fn().mockResolvedValue(rate);

    await expect(new DisplayRateService({ execute } as unknown as GetDisplayRateHandler).getDisplayRate('USD', 'THB')).resolves.toBe(rate);

    expect(execute).toHaveBeenCalledWith({ nativeCurrency: 'USD', displayCurrency: 'THB' });
  });

  it('should delegate the batch form with the natives and the display currency', async () => {
    const result = { displayScale: 2, rates: new Map() };
    const executeMany = jest.fn().mockResolvedValue(result);

    await expect(new DisplayRateService({ executeMany } as unknown as GetDisplayRateHandler).getDisplayRates(['USD', 'JPY'], 'THB')).resolves.toBe(result);

    expect(executeMany).toHaveBeenCalledWith({ nativeCurrencies: ['USD', 'JPY'], displayCurrency: 'THB' });
  });
});
