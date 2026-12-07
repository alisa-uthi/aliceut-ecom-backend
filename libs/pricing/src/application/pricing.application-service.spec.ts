import type { RefreshFxRatesHandler } from './commands/refresh-fx-rates.handler';
import { PricingApplicationService } from './pricing.application-service';
import type { GetDisplayRateHandler } from './queries/get-display-rate.handler';
import type { GetEffectivePriceHandler } from './queries/get-effective-price.handler';

describe('PricingApplicationService', () => {
  const price = { execute: jest.fn(() => Promise.resolve('price')) } as unknown as GetEffectivePriceHandler;
  const display = { execute: jest.fn(() => Promise.resolve('display')) } as unknown as GetDisplayRateHandler;

  it('should delegate refreshRates to the refresh handler', async () => {
    const result = { outcome: 'UNCHANGED', pairs: 0, staleHours: 1 };
    const refresh = { execute: jest.fn(() => Promise.resolve(result)) } as unknown as RefreshFxRatesHandler;

    await expect(new PricingApplicationService(price, display, refresh).refreshRates()).resolves.toBe(result);
  });

  it('should reject refreshRates, not throw, where the jobs module is not imported', async () => {
    let returned: Promise<unknown> | undefined;
    expect(() => {
      returned = new PricingApplicationService(price, display).refreshRates();
    }).not.toThrow();
    await expect(returned).rejects.toThrow('PricingJobsModule');
  });

  it('should delegate the two queries', async () => {
    const service = new PricingApplicationService(price, display);

    await expect(service.getEffectivePrice('o', 'USD')).resolves.toBe('price');
    await expect(service.getDisplayRate('USD', 'THB')).resolves.toBe('display');
  });
});
