import { resolveDisplayCurrency } from './display-currency';

describe('resolveDisplayCurrency', () => {
  it('should use the stored preference and ignore Accept-Language', () => {
    expect(resolveDisplayCurrency('JPY', 'th-TH')).toBe('JPY');
  });

  it('should resolve NULL (Auto) from Accept-Language', () => {
    expect(resolveDisplayCurrency(null, 'th-TH')).toBe('THB');
    expect(resolveDisplayCurrency(null, undefined)).toBe('USD');
  });

  it('should treat an unsupported stored currency as Auto', () => {
    expect(resolveDisplayCurrency('EUR', 'th-TH')).toBe('THB');
  });
});
