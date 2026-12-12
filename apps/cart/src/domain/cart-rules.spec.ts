import { dedupeGuestItems, decideAdd, planMerge, type LiveOffer } from './cart-rules';

const A = '019b0000-0000-7000-8000-00000000000a';
const B = '019b0000-0000-7000-8000-00000000000b';
const C = '019b0000-0000-7000-8000-00000000000c';
const live = (over: Partial<LiveOffer> = {}): LiveOffer => ({ purchasable: true, availableQty: 10, productTitle: 'T', ...over });

describe('decideAdd', () => {
  it('should allow a new offer within stock and the limit', () => {
    expect(decideAdd(undefined, 3, 2, 5)).toEqual({ kind: 'OK' });
  });

  it('should add to the stored quantity before comparing with stock', () => {
    expect(decideAdd(4, 3, 2, 5)).toEqual({ kind: 'EXCEEDS_STOCK', available: 5 });
    expect(decideAdd(3, 3, 2, 5)).toEqual({ kind: 'OK' });
  });

  it('should refuse a 51st distinct offer but allow an increment at 50', () => {
    expect(decideAdd(undefined, 50, 1, 5)).toEqual({ kind: 'LIMIT' });
    expect(decideAdd(1, 50, 1, 5)).toEqual({ kind: 'OK' });
  });

  it('should report stock before the limit', () => {
    expect(decideAdd(undefined, 50, 9, 5)).toEqual({ kind: 'EXCEEDS_STOCK', available: 5 });
  });

  it('should treat zero stock as exceeded', () => {
    expect(decideAdd(undefined, 0, 1, 0)).toEqual({ kind: 'EXCEEDS_STOCK', available: 0 });
  });
});

describe('dedupeGuestItems', () => {
  it('should sum a repeated offer and keep first position', () => {
    expect(dedupeGuestItems([{ offerId: A, quantity: 1 }, { offerId: B, quantity: 2 }, { offerId: A, quantity: 3 }])).toEqual([
      { offerId: A, quantity: 4 },
      { offerId: B, quantity: 2 },
    ]);
  });
});

describe('planMerge', () => {
  it('should add a new offer at the guest quantity', () => {
    const plan = planMerge(new Map(), [{ offerId: A, quantity: 2 }], new Map([[A, live()]]));

    expect(plan.writes).toEqual([{ offerId: A, quantity: 2 }]);
    expect(plan.report).toEqual({ addedCount: 1, cappedItems: [], skippedItems: [] });
  });

  it('should sum with the server quantity and report nothing when within stock', () => {
    const plan = planMerge(new Map([[A, 3]]), [{ offerId: A, quantity: 2 }], new Map([[A, live()]]));

    expect(plan.writes).toEqual([{ offerId: A, quantity: 5 }]);
    expect(plan.report).toEqual({ addedCount: 0, cappedItems: [], skippedItems: [] });
  });

  it('should cap a new offer at available stock and report it', () => {
    const plan = planMerge(new Map(), [{ offerId: A, quantity: 5 }], new Map([[A, live({ availableQty: 3, productTitle: 'Shoe' })]]));

    expect(plan.writes).toEqual([{ offerId: A, quantity: 3 }]);
    expect(plan.report.addedCount).toBe(1);
    expect(plan.report.cappedItems).toEqual([{ offerId: A, productTitle: 'Shoe', requestedQty: 5, appliedQty: 3 }]);
  });

  it('should cap server plus guest at stock for an existing offer, with the sum as requestedQty', () => {
    const plan = planMerge(new Map([[A, 2]]), [{ offerId: A, quantity: 4 }], new Map([[A, live({ availableQty: 5 })]]));

    expect(plan.writes).toEqual([{ offerId: A, quantity: 5 }]);
    expect(plan.report.cappedItems).toEqual([{ offerId: A, productTitle: 'T', requestedQty: 6, appliedQty: 5 }]);
    expect(plan.report.addedCount).toBe(0);
  });

  it('should never lower the server quantity when stock fell below it', () => {
    const plan = planMerge(new Map([[A, 8]]), [{ offerId: A, quantity: 1 }], new Map([[A, live({ availableQty: 3 })]]));

    expect(plan.writes).toEqual([]);
    expect(plan.report.cappedItems).toEqual([{ offerId: A, productTitle: 'T', requestedQty: 9, appliedQty: 8 }]);
  });

  it('should skip an unpurchasable offer and an unknown one as OFFER_UNAVAILABLE', () => {
    const plan = planMerge(new Map(), [{ offerId: A, quantity: 1 }, { offerId: B, quantity: 1 }], new Map([[A, live({ purchasable: false, productTitle: 'Gone' })]]));

    expect(plan.writes).toEqual([]);
    expect(plan.report.skippedItems).toEqual([
      { offerId: A, productTitle: 'Gone', reason: 'OFFER_UNAVAILABLE' },
      { offerId: B, productTitle: null, reason: 'OFFER_UNAVAILABLE' },
    ]);
  });

  it('should skip a zero-stock offer as OUT_OF_STOCK even when it is already in the cart', () => {
    const plan = planMerge(new Map([[A, 2]]), [{ offerId: A, quantity: 1 }, { offerId: B, quantity: 1 }], new Map([[A, live({ availableQty: 0 })], [B, live({ availableQty: 0 })]]));

    expect(plan.writes).toEqual([]);
    expect(plan.report.skippedItems.map((s) => s.reason)).toEqual(['OUT_OF_STOCK', 'OUT_OF_STOCK']);
  });

  it('should skip new offers beyond 50 but still merge into existing lines', () => {
    const existing = new Map(Array.from({ length: 50 }, (_, i) => [`o${String(i)}`, 1] as const));
    const plan = planMerge(existing, [{ offerId: C, quantity: 1 }, { offerId: 'o1', quantity: 1 }], new Map([[C, live()], ['o1', live()]]));

    expect(plan.writes).toEqual([{ offerId: 'o1', quantity: 2 }]);
    expect(plan.report.skippedItems).toEqual([{ offerId: C, productTitle: 'T', reason: 'CART_LIMIT_REACHED' }]);
  });

  it('should stop adding new offers exactly at the 50th', () => {
    const existing = new Map(Array.from({ length: 49 }, (_, i) => [`o${String(i)}`, 1] as const));
    const plan = planMerge(existing, [{ offerId: A, quantity: 1 }, { offerId: B, quantity: 1 }], new Map([[A, live()], [B, live()]]));

    expect(plan.report.addedCount).toBe(1);
    expect(plan.report.skippedItems).toEqual([{ offerId: B, productTitle: 'T', reason: 'CART_LIMIT_REACHED' }]);
  });

  it('should treat a repeated guest offer as one summed line', () => {
    const plan = planMerge(new Map(), [{ offerId: A, quantity: 2 }, { offerId: A, quantity: 3 }], new Map([[A, live({ availableQty: 4 })]]));

    expect(plan.writes).toEqual([{ offerId: A, quantity: 4 }]);
    expect(plan.report.addedCount).toBe(1);
    expect(plan.report.cappedItems).toEqual([{ offerId: A, productTitle: 'T', requestedQty: 5, appliedQty: 4 }]);
  });
});
