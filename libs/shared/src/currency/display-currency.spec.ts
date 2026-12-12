import { AUTO_FALLBACK_CURRENCY, resolveAutoCurrency, SUPPORTED_DISPLAY_CURRENCIES } from './display-currency';

describe('resolveAutoCurrency (ADR-0019 table)', () => {
  it.each([
    ['th-TH', 'THB'],
    ['ja-JP', 'JPY'],
    ['en-SG', 'SGD'],
    ['en-US', 'USD'],
    ['zh-Hant-SG', 'SGD'],
    ['th', 'THB'],
    ['ja', 'JPY'],
    ['en', 'USD'],
    ['TH-th', 'THB'],
  ])('should map %s to %s', (header, expected) => {
    expect(resolveAutoCurrency(header)).toBe(expected);
  });

  it.each([[undefined], [''], ['*'], ['de'], ['fr-FR'], ['en-GB'], ['q=1'], ['th;q=0']])('should fall back to USD for %j', (header) => {
    expect(resolveAutoCurrency(header)).toBe('USD');
  });

  it('should use only the highest-q range: en-GB, th;q=0.8 is USD, never THB', () => {
    expect(resolveAutoCurrency('en-GB, th;q=0.8')).toBe('USD');
    expect(resolveAutoCurrency('en-GB;q=0.5, th;q=0.9')).toBe('THB');
  });

  it('should break a q tie by header order and ignore q=0 and *', () => {
    expect(resolveAutoCurrency('ja-JP, th-TH')).toBe('JPY');
    expect(resolveAutoCurrency('*, ja;q=0, th-TH;q=0.1')).toBe('THB');
  });
});

describe('Auto rule parity (catalog and cart use this one implementation)', () => {
  it('should expose the four V1 display currencies and USD as the last-step fallback', () => {
    expect(SUPPORTED_DISPLAY_CURRENCIES).toEqual(['USD', 'THB', 'JPY', 'SGD']);
    expect(AUTO_FALLBACK_CURRENCY).toBe('USD');
  });

  it('should only ever resolve to a supported display currency', () => {
    for (const header of ['th-TH', 'ja', 'en-SG', 'zh-Hant-SG', 'de-DE', 'en-GB', '', '*', undefined, 'q=1']) {
      expect(SUPPORTED_DISPLAY_CURRENCIES).toContain(resolveAutoCurrency(header));
    }
  });
});
