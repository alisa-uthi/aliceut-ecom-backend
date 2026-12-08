import { resolveEffectivePrice, type LivePrice } from './price-resolver';

const NOW = new Date('2026-03-15T12:00:00Z');
const list = (amount = '100.0000'): LivePrice => ({ priceType: 'LIST', amount, startsAt: null, endsAt: null });
const sale = (amount: string, starts: string, ends: string): LivePrice => ({
  priceType: 'SALE',
  amount,
  startsAt: new Date(starts),
  endsAt: new Date(ends),
});

describe('resolveEffectivePrice', () => {
  it('should resolve to the LIST row when no SALE exists', () => {
    expect(resolveEffectivePrice([list()], NOW)).toEqual({ priceType: 'LIST', amount: '100.0000', compareAtAmount: null, saleEndsAt: null });
  });

  it('should prefer a SALE inside its window and carry the LIST amount as compareAtAmount', () => {
    const rows = [list('100.0000'), sale('80.0000', '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z')];

    expect(resolveEffectivePrice(rows, NOW)).toEqual({
      priceType: 'SALE',
      amount: '80.0000',
      compareAtAmount: '100.0000',
      saleEndsAt: new Date('2026-04-01T00:00:00Z'),
    });
  });

  it('should fall back to LIST for a SALE that has not started or has already ended', () => {
    const future = [list(), sale('80', '2026-04-01T00:00:00Z', '2026-05-01T00:00:00Z')];
    const past = [list(), sale('80', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')];

    expect(resolveEffectivePrice(future, NOW)?.priceType).toBe('LIST');
    expect(resolveEffectivePrice(past, NOW)?.priceType).toBe('LIST');
  });

  it('should treat the window as half-open: live at starts_at, not live at ends_at', () => {
    const rows = [list(), sale('80', '2026-03-15T12:00:00Z', '2026-03-16T12:00:00Z')];

    expect(resolveEffectivePrice(rows, new Date('2026-03-15T12:00:00Z'))?.priceType).toBe('SALE');
    expect(resolveEffectivePrice(rows, new Date('2026-03-16T12:00:00Z'))?.priceType).toBe('LIST');
  });

  it('should pick exactly one of two adjacent sales at their shared instant', () => {
    const rows = [list(), sale('70', '2026-03-01T00:00:00Z', '2026-03-15T12:00:00Z'), sale('60', '2026-03-15T12:00:00Z', '2026-04-01T00:00:00Z')];

    expect(resolveEffectivePrice(rows, NOW)).toMatchObject({ priceType: 'SALE', amount: '60' });
  });

  it('should return null when there is no LIST row, even if a SALE is live, since LIST is the fallback', () => {
    expect(resolveEffectivePrice([sale('80', '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z')], NOW)).toBeNull();
    expect(resolveEffectivePrice([], NOW)).toBeNull();
  });

  it('should pick the most recently started SALE if data ever holds two live ones', () => {
    const rows = [list(), sale('70', '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z'), sale('60', '2026-03-10T00:00:00Z', '2026-04-01T00:00:00Z')];

    expect(resolveEffectivePrice(rows, NOW)).toMatchObject({ amount: '60' });
  });

  it('should ignore a SALE row with no bounded window', () => {
    const rows = [list(), { priceType: 'SALE', amount: '50', startsAt: null, endsAt: null }];

    expect(resolveEffectivePrice(rows, NOW)?.priceType).toBe('LIST');
  });

  it('should never read an account type or a quantity: the resolver signature has neither', () => {
    expect(resolveEffectivePrice.length).toBe(2);
  });
});
