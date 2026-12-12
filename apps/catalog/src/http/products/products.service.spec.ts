import { Logger } from '@nestjs/common';

import type { DisplayRate, OfferPrice } from '@lib/contracts';
import { AppError } from '@lib/shared';

import { ProductsService } from './products.service';
import { ProductNotFoundError } from '../../domain/errors/catalog-errors';
import type { ICatalogRepository, OfferRecord } from '../../domain/repositories/catalog.repository.interface';

/** Stands in for pricing's CurrencyNotSupportedError, which catalog must not import. */
class CurrencyNotSupportedErrorForTest extends AppError {
  readonly code = 'CURRENCY_NOT_SUPPORTED';
}

const PRODUCT = '019b0000-0000-7000-8000-000000000010';
const V1 = '019b0000-0000-7000-8000-000000000021';
const V2 = '019b0000-0000-7000-8000-000000000022';
const S1 = '019b0000-0000-7000-8000-000000000031';
const S2 = '019b0000-0000-7000-8000-000000000032';
const S3 = '019b0000-0000-7000-8000-000000000033';
const O1 = '019b0000-0000-7000-8000-000000000041';
const O2 = '019b0000-0000-7000-8000-000000000042';
const O3 = '019b0000-0000-7000-8000-000000000043';
const ASOF = new Date('2026-03-15T06:00:00Z');

const offer = (id: string, seller: string, variant: string, currency = 'USD'): OfferRecord => ({
  id,
  sellerProfileId: seller,
  variantId: variant,
  nativeCurrencyCode: currency,
  status: 'ACTIVE',
});
const list = (offerId: string, amount: string): OfferPrice => ({ offerId, priceType: 'LIST', amount, compareAtAmount: null, saleEndsAt: null });

const SCALES: Record<string, number> = { USD: 2, THB: 2, JPY: 0, SGD: 2 };
const RATES: Record<string, string> = { 'USD>THB': '34.40000000', 'THB>USD': '0.02900000', 'JPY>THB': '0.23000000' };

interface World {
  product: unknown;
  variants: unknown[];
  images: unknown[];
  offers: OfferRecord[];
  prices: Map<string, OfferPrice>;
  sellers: Array<{ sellerId: string; businessName: string }>;
  stock: Map<string, number>;
  scales: Record<string, number>;
}

function build(overrides: Partial<World> = {}): { service: ProductsService; world: World; repo: Record<string, jest.Mock>; getDisplayRate: jest.Mock } {
  const world: World = {
    product: { id: PRODUCT, title: 'Headphones', brand: 'Sony', description: 'd', categoryId: 'c', status: 'ACTIVE', attributes: { material: 'abs' } },
    variants: [
      { id: V1, sku: 'BLK', attributes: { variantLabel: 'Black' } },
      { id: V2, sku: 'DEFAULT', attributes: {} },
    ],
    images: [{ storageKey: 'products/x/1.jpg', altText: null, position: 0 }],
    offers: [offer(O1, S1, V1), offer(O2, S2, V2)],
    prices: new Map([
      [O1, list(O1, '20.0000')],
      [O2, list(O2, '10.0000')],
    ]),
    sellers: [
      { sellerId: S1, businessName: 'Acme' },
      { sellerId: S2, businessName: 'Bolt' },
    ],
    stock: new Map([[O1, 5]]),
    scales: { ...SCALES, XXX: 3 },
    ...overrides,
  };
  const repo = {
    findActiveProduct: jest.fn(() => Promise.resolve(world.product)),
    findVariants: jest.fn(() => Promise.resolve(world.variants)),
    findImages: jest.fn(() => Promise.resolve(world.images)),
    findActiveOffers: jest.fn(() => Promise.resolve(world.offers)),
  };
  const getDisplayRate = jest.fn((native: string, display: string): Promise<DisplayRate> => {
    if (!(display in SCALES)) {
      return Promise.reject(new CurrencyNotSupportedErrorForTest(display));
    }
    const fxRate = native === display ? null : (RATES[`${native}>${display}`] ?? null);
    return Promise.resolve({
      nativeScale: SCALES[native] ?? 2,
      displayScale: SCALES[display] ?? 2,
      fxRate,
      fxAsOf: fxRate === null ? null : ASOF,
      fxStale: native === display ? false : fxRate === null ? null : false,
    });
  });
  const service = new ProductsService(
    repo as unknown as ICatalogRepository,
    {
      getOfferPrices: jest.fn(() => Promise.resolve(world.prices)),
      getCurrencyScales: jest.fn((codes: readonly string[]) => Promise.resolve(new Map(codes.filter((c) => c in world.scales).map((c) => [c, world.scales[c] as number])))),
    },
    { getDisplayRate, getDisplayRates: jest.fn(() => Promise.reject(new Error('not used by this service'))) },
    { findEligibleSellers: jest.fn(() => Promise.resolve(world.sellers)) },
    { getAvailableQuantities: jest.fn(() => Promise.resolve(world.stock)) },
  );
  return { service, world, repo, getDisplayRate };
}

describe('ProductsService.getProductDetail', () => {
  it('should return the product with variants, images and offers carrying the only prices', async () => {
    const { service } = build();

    const detail = await service.getProductDetail(PRODUCT);

    expect(detail).toMatchObject({ id: PRODUCT, title: 'Headphones', brand: 'Sony', status: 'ACTIVE', attributes: { material: 'abs' } });
    expect(detail.variants).toHaveLength(2);
    expect(detail.images).toHaveLength(1);
    expect(Object.keys(detail)).not.toEqual(expect.arrayContaining(['price', 'amount', 'effectivePrice']));
    expect(detail.offers).toEqual([
      {
        offerId: O1,
        sellerId: S1,
        sellerName: 'Acme',
        variantId: V1,
        variantLabel: 'Black',
        effectivePrice: { amount: '20.00', currency: 'USD', priceType: 'LIST', compareAtAmount: null, saleEndsAt: null },
        availableQty: 5,
        status: 'ACTIVE',
      },
      expect.objectContaining({ offerId: O2, variantId: V2, variantLabel: null, availableQty: 0 }),
    ]);
  });

  it('should render a SALE with its compareAt at the offer currency scale, and a JPY amount without decimals', async () => {
    const ends = new Date('2099-01-01T00:00:00Z');
    const { service } = build({
      offers: [offer(O1, S1, V1, 'JPY')],
      prices: new Map([[O1, { offerId: O1, priceType: 'SALE', amount: '900.0000', compareAtAmount: '1000.0000', saleEndsAt: ends }]]),
    });

    const [first] = (await service.getProductDetail(PRODUCT)).offers;

    expect(first?.effectivePrice).toEqual({ amount: '900', currency: 'JPY', priceType: 'SALE', compareAtAmount: '1000', saleEndsAt: ends });
  });

  it('should drop offers of an ineligible seller and offers with no live price, but keep an offer with no stock row at 0', async () => {
    const { service } = build({
      offers: [offer(O1, S1, V1), offer(O2, S2, V2), offer(O3, S3, V1)],
      prices: new Map([
        [O1, list(O1, '20')],
        [O3, list(O3, '5')],
      ]),
      sellers: [
        { sellerId: S1, businessName: 'Acme' },
        { sellerId: S2, businessName: 'Bolt' },
      ],
      stock: new Map(),
    });

    const { offers } = await service.getProductDetail(PRODUCT);

    expect(offers.map((o) => [o.offerId, o.availableQty])).toEqual([[O1, 0]]);
  });

  it('should never call display-rate for the detail: a de-listed currency still renders with its own scale', async () => {
    const { service, getDisplayRate } = build({ offers: [offer(O1, S1, V1, 'XXX')], prices: new Map([[O1, list(O1, '1.5000')]]) });

    const [first] = (await service.getProductDetail(PRODUCT)).offers;

    expect(first?.effectivePrice).toMatchObject({ amount: '1.500', currency: 'XXX' });
    expect(getDisplayRate).not.toHaveBeenCalled();
  });

  it('should skip an offer whose currency has no scale row, keep the others, and log a warning', async () => {
    const { service } = build({ offers: [offer(O1, S1, V1, 'XXX'), offer(O2, S2, V2)], scales: { USD: 2 } });
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const { offers } = await service.getProductDetail(PRODUCT);

    expect(offers.map((o) => o.offerId)).toEqual([O2]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('XXX'));
    warn.mockRestore();
  });

  it('should return empty offers and skip the cross-domain reads when the product has no active offer', async () => {
    const { service } = build({ offers: [] });

    await expect(service.getProductDetail(PRODUCT)).resolves.toMatchObject({ offers: [] });
  });

  it('should default attributes to an empty object when the column is null', async () => {
    const { service } = build({ product: { id: PRODUCT, title: 't', brand: null, description: null, categoryId: 'c', status: 'ACTIVE', attributes: null } });

    await expect(service.getProductDetail(PRODUCT)).resolves.toMatchObject({ attributes: {}, brand: null, description: null });
  });

  it('should answer ProductNotFoundError for a product that is not ACTIVE (removed or unknown)', async () => {
    const { service } = build({ product: null });

    await expect(service.getProductDetail(PRODUCT)).rejects.toBeInstanceOf(ProductNotFoundError);
  });

  it('should answer ProductNotFoundError for a malformed id without querying', async () => {
    const { service, repo } = build();

    await expect(service.getProductDetail('nope')).rejects.toBeInstanceOf(ProductNotFoundError);
    expect(repo['findActiveProduct']).not.toHaveBeenCalled();
  });
});

describe('ProductsService.getProductOffers', () => {
  const none = { currency: undefined, acceptLanguage: undefined };

  it('should list the cheapest offer first (the default), in the buyer currency, with the display fields', async () => {
    const { service } = build();

    const offers = await service.getProductOffers(PRODUCT, { currency: 'THB', acceptLanguage: undefined });

    expect(offers.map((o) => o.id)).toEqual([O2, O1]);
    expect(offers[0]).toEqual({
      id: O2,
      sellerId: S2,
      sellerName: 'Bolt',
      variantId: V2,
      status: 'ACTIVE',
      effectivePrice: {
        amount: '10.00',
        currency: 'USD',
        priceType: 'LIST',
        compareAtAmount: null,
        saleEndsAt: null,
        displayAmount: '344.00',
        displayCurrency: 'THB',
        fxRate: '34.40000000',
        fxAsOf: ASOF,
        fxStale: false,
      },
      availableQty: 0,
    });
  });

  it('should rank by the converted price across native currencies, not by the raw amount', async () => {
    // 100 THB = 2.90 USD display, 10 USD = 10 USD display: the 100 THB offer is cheaper though 100 > 10.
    const { service } = build({
      offers: [offer(O1, S1, V1, 'USD'), offer(O2, S2, V2, 'THB')],
      prices: new Map([
        [O1, list(O1, '10.0000')],
        [O2, list(O2, '100.0000')],
      ]),
    });

    const offers = await service.getProductOffers(PRODUCT, { currency: 'USD', acceptLanguage: undefined });

    expect(offers.map((o) => [o.id, o.effectivePrice.displayAmount])).toEqual([
      [O2, '2.90'],
      [O1, '10.00'],
    ]);
  });

  it('should break a price tie by the lower offer id whatever order the offers were read in', async () => {
    const equal = new Map([
      [O1, list(O1, '10.0000')],
      [O2, list(O2, '10.0000')],
    ]);
    const forward = build({ prices: equal });
    const backward = build({ prices: equal, offers: [offer(O2, S2, V2), offer(O1, S1, V1)] });

    expect((await forward.service.getProductOffers(PRODUCT, none)).map((o) => o.id)).toEqual([O1, O2]);
    expect((await backward.service.getProductOffers(PRODUCT, none)).map((o) => o.id)).toEqual([O1, O2]);
  });

  it('should fetch each distinct native-to-display rate once, and the native == display pair only for validation', async () => {
    const { service, getDisplayRate } = build({ offers: [offer(O1, S1, V1, 'USD'), offer(O2, S2, V2, 'USD'), offer(O3, S3, V1, 'THB')], prices: new Map([[O1, list(O1, '1')], [O2, list(O2, '2')], [O3, list(O3, '3')]]), sellers: [S1, S2, S3].map((sellerId) => ({ sellerId, businessName: 'x' })) });

    await service.getProductOffers(PRODUCT, { currency: 'THB', acceptLanguage: undefined });

    expect(getDisplayRate.mock.calls).toEqual([['THB', 'THB'], ['USD', 'THB']]);
  });

  it('should not fetch the same pair twice when the offers are already in the display currency', async () => {
    const { service, getDisplayRate } = build();

    await service.getProductOffers(PRODUCT, { currency: 'USD', acceptLanguage: undefined });

    expect(getDisplayRate).toHaveBeenCalledTimes(1);
  });

  it('should convert a 17-digit amount exactly and round once at the display scale', async () => {
    const { service } = build({ offers: [offer(O1, S1, V1)], prices: new Map([[O1, list(O1, '9999999999999.9999')]]) });

    const [first] = await service.getProductOffers(PRODUCT, { currency: 'THB', acceptLanguage: undefined });

    expect(first?.effectivePrice.displayAmount).toBe('344000000000000.00');
  });

  it('should echo the amount for the same currency, with no rate', async () => {
    const { service } = build();

    const [first] = await service.getProductOffers(PRODUCT, { currency: 'USD', acceptLanguage: undefined });

    expect(first?.effectivePrice).toMatchObject({ displayAmount: '10.00', displayCurrency: 'USD', fxRate: null, fxAsOf: null, fxStale: false });
  });

  it('should return null display fields and rank an unconvertible offer last when no FX row exists', async () => {
    const { service } = build({
      offers: [offer(O1, S1, V1, 'SGD'), offer(O2, S2, V2, 'USD')],
      prices: new Map([
        [O1, list(O1, '1.0000')],
        [O2, list(O2, '50.0000')],
      ]),
    });

    const offers = await service.getProductOffers(PRODUCT, { currency: 'THB', acceptLanguage: undefined });

    expect(offers.map((o) => o.id)).toEqual([O2, O1]);
    expect(offers[1]?.effectivePrice).toMatchObject({ displayAmount: null, fxRate: null, fxAsOf: null, fxStale: null });
  });

  it('should resolve the display currency from Accept-Language when currency is absent (ADR-0011)', async () => {
    const { service } = build();

    const [first] = await service.getProductOffers(PRODUCT, { currency: undefined, acceptLanguage: 'th-TH,th;q=0.9' });

    expect(first?.effectivePrice.displayCurrency).toBe('THB');
  });

  it('should fall back to USD with no header, and let an explicit currency win over the header', async () => {
    const { service } = build();

    expect((await service.getProductOffers(PRODUCT, none))[0]?.effectivePrice.displayCurrency).toBe('USD');
    expect((await service.getProductOffers(PRODUCT, { currency: 'JPY', acceptLanguage: 'th-TH' }))[0]?.effectivePrice.displayCurrency).toBe('JPY');
  });

  it('should reject an unsupported currency even when the product has no offers', async () => {
    const { service } = build({ offers: [] });

    await expect(service.getProductOffers(PRODUCT, { currency: 'EUR', acceptLanguage: undefined })).rejects.toBeInstanceOf(CurrencyNotSupportedErrorForTest);
  });

  it('should answer ProductNotFoundError for a product that is not ACTIVE', async () => {
    const { service } = build({ product: null });

    await expect(service.getProductOffers(PRODUCT, none)).rejects.toBeInstanceOf(ProductNotFoundError);
  });

  it('should return an empty list when no offer is eligible', async () => {
    const { service } = build({ sellers: [] });

    await expect(service.getProductOffers(PRODUCT, none)).resolves.toEqual([]);
  });
});
