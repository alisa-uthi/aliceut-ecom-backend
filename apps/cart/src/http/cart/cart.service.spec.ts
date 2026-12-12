import type { DisplayRate, OfferPrice, OfferSummary } from '@lib/contracts';

import { CartService } from './cart.service';
import { CartItemNotFoundError, CartLimitReachedError, InsufficientStockError, OfferNotFoundError } from '../../domain/errors/cart-errors';
import type { CartItemRecord, ICartTransaction } from '../../domain/repositories/cart.repository.interface';

const USER = '019b0000-0000-7000-8000-000000000001';
const CART = '019b0000-0000-7000-8000-000000000002';
const S1 = '019b0000-0000-7000-8000-000000000031';
const O1 = '019b0000-0000-7000-8000-000000000041';
const O2 = '019b0000-0000-7000-8000-000000000042';
const ITEM = '019b0000-0000-7000-8000-000000000051';
const ASOF = new Date('2026-03-15T06:00:00Z');

const summary = (offerId: string, over: Partial<OfferSummary> = {}): OfferSummary => ({
  offerId,
  sellerProfileId: S1,
  nativeCurrencyCode: 'USD',
  status: 'ACTIVE',
  productTitle: 'Headphones',
  variantLabel: null,
  ...over,
});
const price = (offerId: string, amount = '10.00'): OfferPrice => ({ offerId, priceType: 'LIST', amount, compareAtAmount: null, saleEndsAt: null });
const rateOf = (native: string, display: string): DisplayRate =>
  native === display ? { nativeScale: 2, displayScale: 2, fxRate: null, fxAsOf: null, fxStale: false } : { nativeScale: 2, displayScale: 2, fxRate: '34.40000000', fxAsOf: ASOF, fxStale: false };

interface World {
  offers?: Map<string, OfferSummary>;
  prices?: Map<string, OfferPrice>;
  stock?: Map<string, number>;
  eligible?: string[];
  items?: CartItemRecord[];
  preferred?: string | null;
  found?: CartItemRecord | null;
    deleteResult?: boolean;
}

const only = <V>(map: Map<string, V> | undefined, ids: readonly string[]): Map<string, V> => new Map([...(map ?? new Map<string, V>())].filter(([id]) => ids.includes(id)));

function build(world: World = {}) {
  const items = world.items ?? [];
  const tx = {
    items: jest.fn().mockResolvedValue(items),
    addQuantity: jest.fn().mockResolvedValue(undefined),
    setQuantities: jest.fn().mockResolvedValue(undefined),
    setQuantityById: jest.fn().mockResolvedValue(true),
    deleteItem: jest.fn().mockResolvedValue(world.deleteResult ?? true),
    deleteAll: jest.fn().mockResolvedValue(undefined),
  };
  const repository = {
    getOrCreateCart: jest.fn().mockResolvedValue({ id: CART, updatedAt: ASOF }),
    findItems: jest.fn().mockResolvedValue(items),
    findItem: jest.fn().mockResolvedValue(world.found === undefined ? null : world.found),
    withUserLock: jest.fn().mockImplementation((_user: string, work: (t: ICartTransaction) => Promise<unknown>) => work(tx)),
  };
  const offers = { findOffers: jest.fn().mockImplementation((ids: string[]) => Promise.resolve(only(world.offers, ids))) };
  const prices = { getOfferPrices: jest.fn().mockImplementation((ids: string[]) => Promise.resolve(only(world.prices, ids))), getCurrencyScales: jest.fn() };
  const rates = {
    getDisplayRate: jest.fn(),
    getDisplayRates: jest.fn().mockImplementation((natives: string[], d: string) => Promise.resolve({ displayScale: 2, rates: new Map(natives.map((n) => [n, rateOf(n, d)])) })),
  };
  const sellers = { findEligibleSellers: jest.fn().mockImplementation((ids: string[]) => Promise.resolve((world.eligible ?? [S1]).filter((s) => ids.includes(s)).map((s) => ({ sellerId: s, businessName: 'Acme' })))) };
  const stock = { getAvailableQuantities: jest.fn().mockImplementation((ids: string[]) => Promise.resolve(only(world.stock, ids))) };
  const preferences = { getPreferredCurrency: jest.fn().mockResolvedValue(world.preferred ?? null) };
  const service = new CartService(repository, offers, prices, rates, sellers, stock, preferences);
  return { service, repository, tx, offers, prices, rates, sellers, stock, preferences };
}

const active = (): World => ({ offers: new Map([[O1, summary(O1)]]), prices: new Map([[O1, price(O1)]]), stock: new Map([[O1, 10]]) });

describe('CartService.getCart', () => {
  it('should create the cart lazily and return an empty view in the Accept-Language currency for an Auto buyer', async () => {
    const { service, repository, preferences } = build();

    const view = await service.getCart(USER, 'th-TH');

    expect(repository.getOrCreateCart).toHaveBeenCalledWith(USER);
    expect(preferences.getPreferredCurrency).toHaveBeenCalledWith(USER);
    expect(view).toMatchObject({ id: CART, displayCurrency: 'THB', items: [], groups: [] });
  });

  it('should prefer the stored currency over Accept-Language', async () => {
    const { service } = build({ preferred: 'JPY' });

    expect((await service.getCart(USER, 'th-TH')).displayCurrency).toBe('JPY');
  });

  it('should resolve live prices and totals through the ports', async () => {
    const { service, rates, prices } = build({ ...active(), items: [{ id: ITEM, offerId: O1, quantity: 2 }], preferred: 'THB' });

    const view = await service.getCart(USER, undefined);

    expect(prices.getOfferPrices).toHaveBeenCalledWith([O1]);
    expect(rates.getDisplayRates).toHaveBeenCalledTimes(1);
    expect(rates.getDisplayRates).toHaveBeenCalledWith(['USD'], 'THB');
    expect(rates.getDisplayRate).not.toHaveBeenCalled();
    expect(view.items[0]).toMatchObject({ quantity: 2, availableQty: 10, stale: false, productTitle: 'Headphones' });
    expect(view.items[0]!.lineTotal).toMatchObject({ amount: '20.00', displayAmount: '688.00', displayCurrency: 'THB' });
    expect(view.grandTotal.displayAmount).toBe('688.00');
  });

  it('should report an inactive line instead of dropping it', async () => {
    const { service } = build({ ...active(), offers: new Map([[O1, summary(O1, { status: 'INACTIVE' })]]), items: [{ id: ITEM, offerId: O1, quantity: 1 }] });

    const view = await service.getCart(USER, undefined);

    expect(view.items).toHaveLength(1);
    expect(view.items[0]).toMatchObject({ offerStatus: 'INACTIVE', stale: true, unavailableReason: 'OFFER_INACTIVE' });
  });

  it('should mark a line of an ineligible seller stale', async () => {
    const { service } = build({ ...active(), eligible: [], items: [{ id: ITEM, offerId: O1, quantity: 1 }] });

    expect((await service.getCart(USER, undefined)).items[0]).toMatchObject({ stale: true, unavailableReason: 'SELLER_INELIGIBLE' });
  });

  it('should not call the item ports for an empty cart', async () => {
    const { service, offers, stock } = build();

    await service.getCart(USER, undefined);

    expect(offers.findOffers).not.toHaveBeenCalled();
    expect(stock.getAvailableQuantities).not.toHaveBeenCalled();
  });

  it('should ask pricing once, with no natives, for an empty cart (the display scale only)', async () => {
    const { service, rates } = build({ preferred: 'JPY' });

    await service.getCart(USER, undefined);

    expect(rates.getDisplayRates).toHaveBeenCalledTimes(1);
    expect(rates.getDisplayRates).toHaveBeenCalledWith([], 'JPY');
  });

  it('should ask for each distinct native currency once, in one call', async () => {
    const world = {
      ...active(),
      offers: new Map([[O1, summary(O1)], [O2, summary(O2, { nativeCurrencyCode: 'USD' })]]),
      prices: new Map([[O1, price(O1)], [O2, price(O2)]]),
      stock: new Map([[O1, 5], [O2, 5]]),
      items: [{ id: ITEM, offerId: O1, quantity: 1 }, { id: '019b0000-0000-7000-8000-000000000052', offerId: O2, quantity: 1 }],
    };
    const { service, rates } = build(world);

    await service.getCart(USER, undefined);

    expect(rates.getDisplayRates).toHaveBeenCalledTimes(1);
    expect(rates.getDisplayRates.mock.calls[0]![0]).toEqual(['USD']);
  });
});

describe('CartService.addItem', () => {
  it('should add the quantity under the buyer lock and return the updated cart', async () => {
    const { service, tx, repository } = build(active());

    const view = await service.addItem(USER, O1, 2, undefined);

    expect(repository.withUserLock).toHaveBeenCalledWith(USER, expect.any(Function));
    expect(tx.addQuantity).toHaveBeenCalledWith(O1, 2);
    expect(view.id).toBe(CART);
  });

  it.each([
    ['unknown', { offers: new Map<string, OfferSummary>() }],
    ['INACTIVE', { offers: new Map([[O1, summary(O1, { status: 'INACTIVE' })]]) }],
    ['REMOVED', { offers: new Map([[O1, summary(O1, { status: 'REMOVED' })]]) }],
    ['FLAGGED', { offers: new Map([[O1, summary(O1, { status: 'FLAGGED' })]]) }],
    ['no live price', { prices: new Map<string, OfferPrice>() }],
    ['ineligible seller', { eligible: [] as string[] }],
  ])('should answer OFFER_NOT_FOUND for a %s offer and write nothing', async (_name, over) => {
    const { service, tx, repository } = build({ ...active(), ...over });

    await expect(service.addItem(USER, O1, 1, undefined)).rejects.toBeInstanceOf(OfferNotFoundError);
    expect(repository.withUserLock).not.toHaveBeenCalled();
    expect(tx.addQuantity).not.toHaveBeenCalled();
  });

  it('should refuse when stored plus requested exceeds stock, leaving the stored quantity alone', async () => {
    const { service, tx } = build({ ...active(), stock: new Map([[O1, 5]]), items: [{ id: ITEM, offerId: O1, quantity: 4 }] });

    await expect(service.addItem(USER, O1, 2, undefined)).rejects.toBeInstanceOf(InsufficientStockError);
    expect(tx.addQuantity).not.toHaveBeenCalled();
  });

  it('should treat an offer with no stock row as zero available', async () => {
    const { service } = build({ ...active(), stock: new Map() });

    await expect(service.addItem(USER, O1, 1, undefined)).rejects.toMatchObject({ code: 'INSUFFICIENT_STOCK' });
  });

  it('should refuse a 51st distinct offer but accept an increment of one already in a full cart', async () => {
    const full = Array.from({ length: 50 }, (_, i) => ({ id: `i${String(i)}`, offerId: i === 0 ? O2 : `o${String(i)}`, quantity: 1 }));
    const world: World = {
      offers: new Map([[O1, summary(O1)], [O2, summary(O2)]]),
      prices: new Map([[O1, price(O1)], [O2, price(O2)]]),
      stock: new Map([[O1, 10], [O2, 10]]),
      items: full,
    };

    const refused = build(world);
    await expect(refused.service.addItem(USER, O1, 1, undefined)).rejects.toBeInstanceOf(CartLimitReachedError);
    expect(refused.tx.addQuantity).not.toHaveBeenCalled();

    const accepted = build(world);
    await accepted.service.addItem(USER, O2, 1, undefined);
    expect(accepted.tx.addQuantity).toHaveBeenCalledWith(O2, 1);
  });

  it('should propagate a transaction failure without returning a cart', async () => {
    const { service, tx } = build(active());
    tx.addQuantity.mockRejectedValue(new Error('db down'));

    await expect(service.addItem(USER, O1, 1, undefined)).rejects.toThrow('db down');
  });
});

describe('CartService.updateItemQuantity', () => {
  const found = { id: ITEM, offerId: O1, quantity: 1 };

  it('should set the absolute quantity and return the cart', async () => {
    const { service, tx, repository } = build({ ...active(), found, items: [{ ...found, quantity: 4 }] });

    const view = await service.updateItemQuantity(USER, ITEM, 4, undefined);

    expect(repository.findItem).toHaveBeenCalledWith(USER, ITEM);
    expect(tx.setQuantityById).toHaveBeenCalledWith(ITEM, 4);
    expect(view.items[0]!.quantity).toBe(4);
  });

  it('should answer 404 for an item that is not in this buyer cart, without reading stock', async () => {
    const { service, stock, tx } = build({ found: null });

    await expect(service.updateItemQuantity(USER, ITEM, 1, undefined)).rejects.toBeInstanceOf(CartItemNotFoundError);
    expect(stock.getAvailableQuantities).not.toHaveBeenCalled();
    expect(tx.setQuantityById).not.toHaveBeenCalled();
  });

  it('should answer 404 for a malformed id without querying', async () => {
    const { service, repository } = build();

    await expect(service.updateItemQuantity(USER, 'not-a-uuid', 1, undefined)).rejects.toBeInstanceOf(CartItemNotFoundError);
    expect(repository.findItem).not.toHaveBeenCalled();
  });

  it('should refuse a RAISE above live stock', async () => {
    const { service, tx } = build({ ...active(), found, items: [found], stock: new Map([[O1, 3]]) });

    await expect(service.updateItemQuantity(USER, ITEM, 4, undefined)).rejects.toBeInstanceOf(InsufficientStockError);
    expect(tx.setQuantityById).not.toHaveBeenCalled();
  });

  it('should always allow lowering or keeping a quantity, even above live stock and at stock 0', async () => {
    const five = { id: ITEM, offerId: O1, quantity: 5 };
    const lower = build({ ...active(), found: five, items: [five], stock: new Map([[O1, 2]]) });
    await lower.service.updateItemQuantity(USER, ITEM, 3, undefined);
    expect(lower.tx.setQuantityById).toHaveBeenCalledWith(ITEM, 3);

    const same = build({ ...active(), found: five, items: [five], stock: new Map([[O1, 2]]) });
    await same.service.updateItemQuantity(USER, ITEM, 5, undefined);
    expect(same.tx.setQuantityById).toHaveBeenCalledWith(ITEM, 5);

    const noStock = build({ ...active(), found: five, items: [five], stock: new Map([[O1, 0]]) });
    await noStock.service.updateItemQuantity(USER, ITEM, 1, undefined);
    expect(noStock.tx.setQuantityById).toHaveBeenCalledWith(ITEM, 1);

    const raise = build({ ...active(), found: five, items: [five], stock: new Map([[O1, 2]]) });
    await expect(raise.service.updateItemQuantity(USER, ITEM, 6, undefined)).rejects.toBeInstanceOf(InsufficientStockError);
  });

  it('should accept a quantity exactly equal to stock', async () => {
    const { service, tx } = build({ ...active(), found, items: [found], stock: new Map([[O1, 3]]) });

    await service.updateItemQuantity(USER, ITEM, 3, undefined);

    expect(tx.setQuantityById).toHaveBeenCalledWith(ITEM, 3);
  });

  it('should answer 404 when the item was deleted between the read and the lock', async () => {
    const { service, tx } = build({ ...active(), found, items: [] });

    await expect(service.updateItemQuantity(USER, ITEM, 2, undefined)).rejects.toBeInstanceOf(CartItemNotFoundError);
    expect(tx.setQuantityById).not.toHaveBeenCalled();
  });
});

describe('CartService.removeItem and clearCart', () => {
  it('should delete the item under the lock', async () => {
    const { service, tx } = build();

    await expect(service.removeItem(USER, ITEM)).resolves.toBeUndefined();
    expect(tx.deleteItem).toHaveBeenCalledWith(ITEM);
  });

  it('should answer 404 when nothing was deleted (absent, another buyer, or already removed)', async () => {
    const { service } = build({ deleteResult: false });

    await expect(service.removeItem(USER, ITEM)).rejects.toBeInstanceOf(CartItemNotFoundError);
  });

  it('should answer 404 for a malformed id without a transaction', async () => {
    const { service, repository } = build();

    await expect(service.removeItem(USER, 'x')).rejects.toBeInstanceOf(CartItemNotFoundError);
    expect(repository.withUserLock).not.toHaveBeenCalled();
  });

  it('should clear the cart under the lock', async () => {
    const { service, tx } = build();

    await expect(service.clearCart(USER)).resolves.toBeUndefined();
    expect(tx.deleteAll).toHaveBeenCalled();
  });
});

describe('CartService.mergeGuestCart', () => {
  it('should sum with the server quantity, cap at live stock and return the report with the cart', async () => {
    const { service, tx } = build({ ...active(), stock: new Map([[O1, 5]]), items: [{ id: ITEM, offerId: O1, quantity: 3 }] });

    const result = await service.mergeGuestCart(USER, [{ offerId: O1, quantity: 4 }], undefined);

    expect(tx.setQuantities).toHaveBeenCalledWith([{ offerId: O1, quantity: 5 }]);
    expect(result.mergeReport.cappedItems).toEqual([{ offerId: O1, productTitle: 'Headphones', requestedQty: 7, appliedQty: 5 }]);
    expect(result.cart.id).toBe(CART);
  });

  it('should report a skipped removed offer and an unknown one and write nothing', async () => {
    const { service, tx } = build({ ...active(), offers: new Map([[O1, summary(O1, { status: 'REMOVED' })]]) });

    const result = await service.mergeGuestCart(USER, [{ offerId: O1, quantity: 1 }, { offerId: O2, quantity: 1 }], undefined);

    expect(tx.setQuantities).not.toHaveBeenCalled();
    expect(result.mergeReport.skippedItems).toEqual([
      { offerId: O1, productTitle: 'Headphones', reason: 'OFFER_UNAVAILABLE' },
      { offerId: O2, productTitle: null, reason: 'OFFER_UNAVAILABLE' },
    ]);
  });

  it('should skip a priced, active offer with no stock row as OUT_OF_STOCK', async () => {
    const { service } = build({ ...active(), stock: new Map() });

    const result = await service.mergeGuestCart(USER, [{ offerId: O1, quantity: 1 }], undefined);

    expect(result.mergeReport.skippedItems).toEqual([{ offerId: O1, productTitle: 'Headphones', reason: 'OUT_OF_STOCK' }]);
  });

  it('should skip an offer with no live price or an ineligible seller as OFFER_UNAVAILABLE', async () => {
    const noPrice = build({ ...active(), prices: new Map() });
    const noSeller = build({ ...active(), eligible: [] });

    expect((await noPrice.service.mergeGuestCart(USER, [{ offerId: O1, quantity: 1 }], undefined)).mergeReport.skippedItems[0]!.reason).toBe('OFFER_UNAVAILABLE');
    expect((await noSeller.service.mergeGuestCart(USER, [{ offerId: O1, quantity: 1 }], undefined)).mergeReport.skippedItems[0]!.reason).toBe('OFFER_UNAVAILABLE');
  });

  it('should be a no-op returning the cart for an empty guest list, without calling the item ports for the guest', async () => {
    const { service, tx } = build({ ...active(), items: [{ id: ITEM, offerId: O1, quantity: 1 }] });

    const result = await service.mergeGuestCart(USER, [], undefined);

    expect(tx.setQuantities).not.toHaveBeenCalled();
    expect(result.mergeReport).toEqual({ addedCount: 0, cappedItems: [], skippedItems: [] });
    expect(result.cart.items).toHaveLength(1);
  });

  it('should propagate (roll back) when a write fails', async () => {
    const { service, tx } = build(active());
    tx.setQuantities.mockRejectedValue(new Error('boom'));

    await expect(service.mergeGuestCart(USER, [{ offerId: O1, quantity: 1 }], undefined)).rejects.toThrow('boom');
  });
});
