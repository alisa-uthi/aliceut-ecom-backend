import { DisplayRateService } from './display-rate.service';
import type { GetDisplayRateHandler } from './get-display-rate.handler';

describe('DisplayRateService', () => {
  it('should delegate to the display-rate handler with the native and display currency', async () => {
    const rate = { nativeScale: 2, displayScale: 2, fxRate: null, fxAsOf: null, fxStale: false };
    const execute = jest.fn().mockResolvedValue(rate);

    await expect(new DisplayRateService({ execute } as unknown as GetDisplayRateHandler).getDisplayRate('USD', 'THB')).resolves.toBe(rate);

    expect(execute).toHaveBeenCalledWith({ nativeCurrency: 'USD', displayCurrency: 'THB' });
  });
});
