import { validate } from 'class-validator';

import { EffectivePriceQueryDto } from './dto/effective-price.dto';
import type { GetEffectivePriceHandler } from './get-effective-price.handler';
import type { EffectivePrice } from './get-effective-price.handler';
import { PricingController } from './pricing.controller';

const OFFER_ID = '019b0000-0000-7000-8000-000000000001';

function price(overrides: Partial<EffectivePrice> = {}): EffectivePrice {
  return {
    offerId: OFFER_ID,
    amount: '99.99',
    currency: 'USD',
    priceType: 'LIST',
    compareAtAmount: null,
    saleEndsAt: null,
    displayCurrency: 'USD',
    displayAmount: '99.99',
    fxRate: null,
    fxAsOf: null,
    fxStale: false,
    ...overrides,
  };
}

function controllerReturning(result: EffectivePrice): { controller: PricingController; getEffectivePrice: jest.Mock } {
  const getEffectivePrice = jest.fn().mockResolvedValue(result);
  return { controller: new PricingController({ execute: getEffectivePrice } as unknown as GetEffectivePriceHandler), getEffectivePrice };
}

describe('PricingController', () => {
  it('should pass the offer id and the requested currency to the application service', async () => {
    const { controller, getEffectivePrice } = controllerReturning(price());

    await controller.getEffectivePrice(OFFER_ID, { currency: 'THB' });

    expect(getEffectivePrice).toHaveBeenCalledWith({ offerId: OFFER_ID, currency: 'THB' });
  });

  it('should wrap the result in { data } and keep null dates null', async () => {
    const { controller } = controllerReturning(price());

    await expect(controller.getEffectivePrice(OFFER_ID, { currency: 'USD' })).resolves.toEqual({
      data: expect.objectContaining({ saleEndsAt: null, fxAsOf: null, fxStale: false, fxRate: null }) as unknown,
    });
  });

  it('should serialise the sale end and the FX as-of as ISO 8601 strings', async () => {
    const { controller } = controllerReturning(
      price({ priceType: 'SALE', saleEndsAt: new Date('2026-04-01T00:00:00Z'), fxAsOf: new Date('2026-03-15T06:00:00Z'), fxRate: '34.40000000', fxStale: false }),
    );

    const { data } = await controller.getEffectivePrice(OFFER_ID, { currency: 'THB' });

    expect(data.saleEndsAt).toBe('2026-04-01T00:00:00.000Z');
    expect(data.fxAsOf).toBe('2026-03-15T06:00:00.000Z');
  });

  it('should let an application error through untouched, for the exception filter to map', async () => {
    const getEffectivePrice = jest.fn().mockRejectedValue(new Error('boom'));
    const controller = new PricingController({ execute: getEffectivePrice } as unknown as GetEffectivePriceHandler);

    await expect(controller.getEffectivePrice(OFFER_ID, { currency: 'USD' })).rejects.toThrow('boom');
  });
});

describe('EffectivePriceQueryDto', () => {
  const check = async (currency: unknown): Promise<string[]> => {
    const dto = Object.assign(new EffectivePriceQueryDto(), { currency });
    return (await validate(dto)).flatMap((e) => Object.values(e.constraints ?? {}));
  };

  it.each(['USD', 'THB', 'JPY', 'SGD', 'EUR'])('should accept the well-formed code %s (support is a service check, not a shape check)', async (code) => {
    await expect(check(code)).resolves.toEqual([]);
  });

  it.each([undefined, '', 'usd', 'US', 'USDX', 'U1D', 123])('should reject %p', async (value) => {
    expect((await check(value)).length).toBeGreaterThan(0);
  });
});
