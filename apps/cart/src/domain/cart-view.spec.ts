import { buildCartView, type CartViewInput, type OfferInfo, type PriceInfo, type RateInfo } from './cart-view';

const S1 = '019b0000-0000-7000-8000-000000000031';
const S2 = '019b0000-0000-7000-8000-000000000032';
const ASOF = new Date('2026-03-15T06:00:00Z');
const OLDER = new Date('2026-03-14T06:00:00Z');

const offer = (seller: string, currency: string, over: Partial<OfferInfo> = {}): OfferInfo => ({ sellerProfileId: seller, nativeCurrencyCode: currency, status: 'ACTIVE', productTitle: 'P', variantLabel: null, ...over });
const price = (amount: string, priceType: PriceInfo['priceType'] = 'LIST'): PriceInfo => ({ priceType, amount });
const same = (scale: number): RateInfo => ({ nativeScale: scale, displayScale: scale, fxRate: null, fxAsOf: null, fxStale: false });
const rate = (nativeScale: number, displayScale: number, fxRate: string | null, asOf: Date | null = ASOF, stale: boolean | null = false): RateInfo => ({
  nativeScale,
  displayScale,
  fxRate,
  fxAsOf: fxRate === null ? null : asOf,
  fxStale: fxRate === null ? null : stale,
});

function input(over: Partial<CartViewInput>): CartViewInput {
  return {
    cartId: 'cart',
    updatedAt: ASOF,
    displayCurrency: 'THB',
    displayScale: 2,
    lines: [],
    offers: new Map(),
    prices: new Map(),
    rates: new Map([['THB', same(2)]]),
    sellerNames: new Map([[S1, 'Acme'], [S2, 'Beta']]),
    availableQty: new Map(),
    ...over,
  };
}

describe('buildCartView', () => {
  it('should render an empty cart with zero totals at the display scale', () => {
    const view = buildCartView(input({}));

    expect(view.items).toEqual([]);
    expect(view.groups).toEqual([]);
    expect(view.itemSubtotal).toEqual({ displayAmount: '0.00', displayCurrency: 'THB', fxAsOf: null, fxStale: false, complete: true });
    expect(view.grandTotal).toEqual(view.itemSubtotal);
    expect(view.shippingTotal).toEqual({ displayAmount: '0.00', displayCurrency: 'THB' });
    expect(view.taxTotal).toEqual({ displayAmount: '0.00', displayCurrency: 'THB' });
  });

  it('should use the display scale of the currency for zero totals (JPY has none)', () => {
    const view = buildCartView(input({ displayCurrency: 'JPY', displayScale: 0, rates: new Map([['JPY', same(0)]]) }));

    expect(view.shippingTotal.displayAmount).toBe('0');
    expect(view.grandTotal.displayAmount).toBe('0');
  });

  it('should echo a same-currency line with no rate and compute the line total on the server', () => {
    const view = buildCartView(
      input({
        lines: [{ id: 'i1', offerId: 'o1', quantity: 3 }],
        offers: new Map([['o1', offer(S1, 'THB', { productTitle: 'Shoe', variantLabel: 'Black / M' })]]),
        prices: new Map([['o1', price('99.99', 'SALE')]]),
        availableQty: new Map([['o1', 7]]),
      }),
    );

    const line = view.items[0]!;
    expect(line).toMatchObject({ id: 'i1', productTitle: 'Shoe', variantLabel: 'Black / M', sellerName: 'Acme', quantity: 3, availableQty: 7, offerStatus: 'ACTIVE', stale: false, unavailableReason: null });
    expect(line.effectivePrice).toEqual({ amount: '99.99', currency: 'THB', priceType: 'SALE', displayAmount: '99.99', displayCurrency: 'THB', fxRate: null, fxAsOf: null, fxStale: false });
    expect(line.lineTotal).toEqual({ amount: '299.97', currency: 'THB', displayAmount: '299.97', displayCurrency: 'THB', fxAsOf: null, fxStale: false });
    expect(view.groups).toEqual([
      { sellerId: S1, sellerName: 'Acme', currency: 'THB', cartItemIds: ['i1'], subtotal: '299.97', displaySubtotal: '299.97', displayCurrency: 'THB', fxAsOf: null, fxStale: false },
    ]);
    expect(view.itemSubtotal).toMatchObject({ displayAmount: '299.97', complete: true, fxAsOf: null, fxStale: false });
  });

  it('should convert a cross-currency line once at the display scale and carry the rate fields', () => {
    const view = buildCartView(
      input({
        lines: [{ id: 'i1', offerId: 'o1', quantity: 2 }],
        offers: new Map([['o1', offer(S1, 'USD')]]),
        prices: new Map([['o1', price('99.99')]]),
        rates: new Map([['USD', rate(2, 2, '34.40000000')], ['THB', same(2)]]),
      }),
    );

    const line = view.items[0]!;
    expect(line.effectivePrice).toMatchObject({ amount: '99.99', currency: 'USD', displayAmount: '3439.66', fxRate: '34.40000000', fxAsOf: ASOF, fxStale: false });
    // 199.98 x 34.4 = 6879.312, rounded once: converting the rounded unit price (3439.66 x 2 = 6879.32) would be wrong.
    expect(line.lineTotal).toEqual({ amount: '199.98', currency: 'USD', displayAmount: '6879.31', displayCurrency: 'THB', fxAsOf: ASOF, fxStale: false });
    expect(view.groups[0]).toMatchObject({ currency: 'USD', subtotal: '199.98', displaySubtotal: '6879.31', fxAsOf: ASOF, fxStale: false });
    expect(view.itemSubtotal).toEqual({ displayAmount: '6879.31', displayCurrency: 'THB', fxAsOf: ASOF, fxStale: false, complete: true });
  });

  it('should render a zero-decimal native currency without a fractional part and a zero-decimal display currency likewise', () => {
    const view = buildCartView(
      input({
        displayCurrency: 'JPY',
        displayScale: 0,
        lines: [{ id: 'i1', offerId: 'o1', quantity: 3 }],
        offers: new Map([['o1', offer(S1, 'USD')]]),
        prices: new Map([['o1', price('10.50')]]),
        rates: new Map([['USD', rate(2, 0, '150.12345678')], ['JPY', same(0)]]),
      }),
    );

    expect(view.items[0]!.lineTotal).toMatchObject({ amount: '31.50', displayAmount: '4729', displayCurrency: 'JPY' });
    expect(view.itemSubtotal.displayAmount).toBe('4729');
  });

  it('should keep a missing FX rate as a null display amount, mark the total incomplete and sum only the convertible groups', () => {
    const view = buildCartView(
      input({
        lines: [{ id: 'i1', offerId: 'o1', quantity: 1 }, { id: 'i2', offerId: 'o2', quantity: 1 }],
        offers: new Map([['o1', offer(S1, 'THB')], ['o2', offer(S2, 'SGD')]]),
        prices: new Map([['o1', price('100.00')], ['o2', price('10.00')]]),
        rates: new Map([['THB', same(2)], ['SGD', rate(2, 2, null)]]),
      }),
    );

    expect(view.items[1]!.effectivePrice).toMatchObject({ amount: '10.00', displayAmount: null, fxRate: null, fxAsOf: null, fxStale: null });
    expect(view.groups[1]).toMatchObject({ currency: 'SGD', subtotal: '10.00', displaySubtotal: null, fxAsOf: null, fxStale: null });
    expect(view.itemSubtotal).toMatchObject({ displayAmount: '100.00', complete: false });
    expect(view.grandTotal).toMatchObject({ displayAmount: '100.00', complete: false });
  });

  it('should take the oldest rate timestamp and any stale flag for the item subtotal', () => {
    const view = buildCartView(
      input({
        lines: [{ id: 'i1', offerId: 'o1', quantity: 1 }, { id: 'i2', offerId: 'o2', quantity: 1 }],
        offers: new Map([['o1', offer(S1, 'USD')], ['o2', offer(S2, 'SGD')]]),
        prices: new Map([['o1', price('1.00')], ['o2', price('1.00')]]),
        rates: new Map([['USD', rate(2, 2, '34.00000000', ASOF, false)], ['SGD', rate(2, 2, '25.00000000', OLDER, true)], ['THB', same(2)]]),
      }),
    );

    expect(view.itemSubtotal).toEqual({ displayAmount: '59.00', displayCurrency: 'THB', fxAsOf: OLDER, fxStale: true, complete: true });
  });

  it('should group by seller and currency, summing rounded line totals', () => {
    const view = buildCartView(
      input({
        lines: [{ id: 'i1', offerId: 'o1', quantity: 1 }, { id: 'i2', offerId: 'o2', quantity: 2 }, { id: 'i3', offerId: 'o3', quantity: 1 }],
        offers: new Map([['o1', offer(S1, 'THB')], ['o2', offer(S1, 'THB')], ['o3', offer(S2, 'THB')]]),
        prices: new Map([['o1', price('10.10')], ['o2', price('0.05')], ['o3', price('5.00')]]),
      }),
    );

    expect(view.groups.map((g) => [g.sellerId, g.cartItemIds, g.subtotal])).toEqual([
      [S1, ['i1', 'i2'], '10.20'],
      [S2, ['i3'], '5.00'],
    ]);
    expect(view.itemSubtotal.displayAmount).toBe('15.20');
  });

  it('should split one seller into two groups when the offers have different currencies', () => {
    const view = buildCartView(
      input({
        lines: [{ id: 'i1', offerId: 'o1', quantity: 1 }, { id: 'i2', offerId: 'o2', quantity: 1 }],
        offers: new Map([['o1', offer(S1, 'THB')], ['o2', offer(S1, 'USD')]]),
        prices: new Map([['o1', price('1.00')], ['o2', price('1.00')]]),
        rates: new Map([['THB', same(2)], ['USD', rate(2, 2, '34.00000000')]]),
      }),
    );

    expect(view.groups.map((g) => g.currency)).toEqual(['THB', 'USD']);
    expect(view.itemSubtotal.displayAmount).toBe('35.00');
  });

  it.each([
    ['INACTIVE', 'OFFER_INACTIVE'],
    ['REMOVED', 'OFFER_REMOVED'],
    ['FLAGGED', 'OFFER_FLAGGED'],
  ])('should flag a %s offer stale with %s, keep it listed and leave it out of groups and totals', (status, reason) => {
    const view = buildCartView(
      input({
        lines: [{ id: 'i1', offerId: 'o1', quantity: 1 }, { id: 'i2', offerId: 'o2', quantity: 1 }],
        offers: new Map([['o1', offer(S1, 'THB', { status })], ['o2', offer(S1, 'THB')]]),
        prices: new Map([['o1', price('50.00')], ['o2', price('10.00')]]),
      }),
    );

    expect(view.items).toHaveLength(2);
    expect(view.items[0]).toMatchObject({ id: 'i1', offerStatus: status, stale: true, unavailableReason: reason });
    expect(view.items[0]!.effectivePrice).not.toBeNull();
    expect(view.groups[0]!.cartItemIds).toEqual(['i2']);
    expect(view.itemSubtotal.displayAmount).toBe('10.00');
  });

  it('should flag an ineligible seller as stale', () => {
    const view = buildCartView(
      input({
        lines: [{ id: 'i1', offerId: 'o1', quantity: 1 }],
        offers: new Map([['o1', offer('019b0000-0000-7000-8000-0000000000ff', 'THB')]]),
        prices: new Map([['o1', price('5.00')]]),
      }),
    );

    expect(view.items[0]).toMatchObject({ stale: true, unavailableReason: 'SELLER_INELIGIBLE', sellerName: null });
    expect(view.groups).toEqual([]);
  });

  it('should flag an offer with no live price as stale with null price fields', () => {
    const view = buildCartView(input({ lines: [{ id: 'i1', offerId: 'o1', quantity: 1 }], offers: new Map([['o1', offer(S1, 'THB')]]) }));

    expect(view.items[0]).toMatchObject({ stale: true, unavailableReason: 'NO_PRICE', effectivePrice: null, lineTotal: null });
    expect(view.itemSubtotal).toMatchObject({ displayAmount: '0.00', complete: true });
  });

  it('should report a line whose offer is unknown to the catalog as a REMOVED stale line, not drop it', () => {
    const view = buildCartView(input({ lines: [{ id: 'i1', offerId: 'gone', quantity: 2 }] }));

    expect(view.items[0]).toMatchObject({ id: 'i1', offerId: 'gone', quantity: 2, offerStatus: 'REMOVED', stale: true, unavailableReason: 'OFFER_REMOVED', productTitle: '', sellerId: null });
  });

  it('should report availableQty 0 for an offer with no stock row', () => {
    const view = buildCartView(input({ lines: [{ id: 'i1', offerId: 'o1', quantity: 1 }], offers: new Map([['o1', offer(S1, 'THB')]]), prices: new Map([['o1', price('1.00')]]) }));

    expect(view.items[0]!.availableQty).toBe(0);
  });

  it('should round a half up at the native scale', () => {
    const view = buildCartView(
      input({ lines: [{ id: 'i1', offerId: 'o1', quantity: 1 }], offers: new Map([['o1', offer(S1, 'THB')]]), prices: new Map([['o1', price('0.0050')]]) }),
    );

    expect(view.items[0]!.effectivePrice!.amount).toBe('0.01');
  });

  it('should keep full precision through quantity multiplication and the display conversion, rounding only once at the end', () => {
    const view = buildCartView(
      input({
        lines: [{ id: 'i1', offerId: 'o1', quantity: 99_999 }],
        offers: new Map([['o1', offer(S1, 'USD')]]),
        prices: new Map([['o1', price('999999999999999.9999')]]),
        rates: new Map([['USD', rate(4, 2, '34.40000000')], ['THB', same(2)]]),
      }),
    );

    // The default 20 significant digits would drop the last digit of the exact product (...0.0000 instead of ...0.0001).
    expect(view.items[0]!.lineTotal).toMatchObject({ amount: '99998999999999999990.0001', displayAmount: '3439965599999999999656.00' });
    expect(view.groups[0]!.subtotal).toBe('99998999999999999990.0001');
  });
});
