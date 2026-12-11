import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { OffersQueryDto } from './dto/product.dto';
import { ProductsController } from './products.controller';
import type { ProductsService } from './products.service';

const ENDS = new Date('2099-01-01T00:00:00Z');
const ASOF = new Date('2026-03-15T06:00:00Z');

describe('ProductsController', () => {
  it('should serialise sale end as ISO 8601 on the detail offers and keep nulls', async () => {
    const getProductDetail = jest.fn().mockResolvedValue({
      id: 'p',
      offers: [
        { offerId: 'o1', effectivePrice: { amount: '1.00', currency: 'USD', priceType: 'SALE', compareAtAmount: '2.00', saleEndsAt: ENDS } },
        { offerId: 'o2', effectivePrice: { amount: '1.00', currency: 'USD', priceType: 'LIST', compareAtAmount: null, saleEndsAt: null } },
      ],
    });
    const controller = new ProductsController({ getProductDetail } as unknown as ProductsService);

    const res = await controller.getProductDetail('p');

    expect(getProductDetail).toHaveBeenCalledWith('p');
    expect(res.data.offers.map((o) => o.effectivePrice.saleEndsAt)).toEqual(['2099-01-01T00:00:00.000Z', null]);
  });

  it('should pass currency and the Accept-Language header to the service and serialise the dates', async () => {
    const getProductOffers = jest.fn().mockResolvedValue([
      { id: 'o1', effectivePrice: { amount: '1.00', saleEndsAt: ENDS, fxAsOf: ASOF }, availableQty: 1 },
      { id: 'o2', effectivePrice: { amount: '1.00', saleEndsAt: null, fxAsOf: null }, availableQty: 0 },
    ]);
    const controller = new ProductsController({ getProductOffers } as unknown as ProductsService);

    const res = await controller.getProductOffers('p', { currency: 'THB' }, 'th-TH');

    expect(getProductOffers).toHaveBeenCalledWith('p', { currency: 'THB', acceptLanguage: 'th-TH' });
    expect(res.data.map((o) => [o.effectivePrice.saleEndsAt, o.effectivePrice.fxAsOf])).toEqual([
      ['2099-01-01T00:00:00.000Z', '2026-03-15T06:00:00.000Z'],
      [null, null],
    ]);
  });
});

describe('OffersQueryDto', () => {
  const check = async (currency: unknown): Promise<number> => {
    const dto = plainToInstance(OffersQueryDto, currency === undefined ? {} : { currency });
    return (await validate(dto)).length;
  };

  it('should accept an absent currency and a three-letter upper-case code', async () => {
    expect(await check(undefined)).toBe(0);
    expect(await check('THB')).toBe(0);
  });

  it('should upper-case the currency before validating, so thb is THB', async () => {
    const dto = plainToInstance(OffersQueryDto, { currency: 'thb' });

    expect(dto.currency).toBe('THB');
    expect(await validate(dto)).toHaveLength(0);
  });

  it.each(['US', 'USDX', '123', ''])('should reject %j', async (value) => {
    expect(await check(value)).toBeGreaterThan(0);
  });
});
