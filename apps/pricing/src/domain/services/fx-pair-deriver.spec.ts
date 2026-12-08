import Decimal from 'decimal.js';

import { deriveFxPairs, FX_CURRENCIES } from './fx-pair-deriver';

const asOf = new Date('2026-12-07T00:00:01.000Z');
const quote = { THB: '33.994279', JPY: '160.72343', SGD: '1.295633' };

// Expected values computed independently with a one-off decimal.js script (precision 60, ROUND_HALF_UP, 8 dp).
const EXPECTED: Record<string, string> = {
  'USD>THB': '33.99427900',
  'USD>JPY': '160.72343000',
  'USD>SGD': '1.29563300',
  'THB>USD': '0.02941671',
  'THB>JPY': '4.72795525',
  'THB>SGD': '0.03811327',
  'JPY>USD': '0.00622187',
  'JPY>THB': '0.21150792',
  'JPY>SGD': '0.00806126',
  'SGD>USD': '0.77182350',
  'SGD>THB': '26.23758348',
  'SGD>JPY': '124.05012067',
};

const asMap = (pairs: ReadonlyArray<{ base: string; quote: string; rate: string }>): Record<string, string> =>
  Object.fromEntries(pairs.map((p) => [`${p.base}>${p.quote}`, p.rate]));

describe('deriveFxPairs', () => {
  it('should derive all twelve ordered pairs with exact 8 dp strings', () => {
    const result = deriveFxPairs({ asOf, rates: quote });
    expect(result.skipped).toEqual([]);
    expect(result.pairs).toHaveLength(12);
    expect(asMap(result.pairs)).toEqual(EXPECTED);
  });

  it('should ignore a USD entry in the input', () => {
    const result = deriveFxPairs({ asOf, rates: { ...quote, USD: '1' } });
    expect(asMap(result.pairs)).toEqual(EXPECTED);
  });

  it('should round half up when the 9th fractional digit is 5', () => {
    // 1/512 = 0.001953125 exactly; half-up gives ...313 (half-even would give ...312)
    const result = deriveFxPairs({ asOf, rates: { THB: '512', JPY: '100', SGD: '2' } });
    expect(asMap(result.pairs)['THB>USD']).toBe('0.00195313');
  });

  it('should keep inverse pairs within one unit of the 8th digit', () => {
    const map = asMap(deriveFxPairs({ asOf, rates: quote }).pairs);
    for (const base of FX_CURRENCIES) {
      for (const q of FX_CURRENCIES) {
        if (base === q) continue;
        const ab = new Decimal(map[`${base}>${q}`] as string);
        const ba = new Decimal(map[`${q}>${base}`] as string);
        // each rate carries at most half a unit of the 8th digit of error: |ab*ba - 1| <= 0.5e-8 * (ab + ba)
        const bound = ab.plus(ba).times('0.5e-8');
        expect(ab.times(ba).minus(1).abs().lte(bound)).toBe(true);
      }
    }
  });

  it('should skip exactly the six pairs involving a missing currency', () => {
    const result = deriveFxPairs({ asOf, rates: { THB: quote.THB, SGD: quote.SGD } });
    expect(result.skipped).toEqual(['JPY']);
    expect(result.pairs).toHaveLength(6);
    expect(result.pairs.some((p) => p.base === 'JPY' || p.quote === 'JPY')).toBe(false);
    expect(asMap(result.pairs)['THB>SGD']).toBe(EXPECTED['THB>SGD']);
  });

  it.each(['0', '-1.5', '0.0', 'abc', '1e-7', 'Infinity', 'NaN', ''])('should skip a currency whose rate is %p', (bad) => {
    const result = deriveFxPairs({ asOf, rates: { ...quote, THB: bad } });
    expect(result.skipped).toEqual(['THB']);
    expect(result.pairs).toHaveLength(6);
  });

  it('should keep a rate with more than 15 significant digits exact', () => {
    const result = deriveFxPairs({ asOf, rates: { THB: '0.1234567891234567', JPY: '1', SGD: '1' } });
    // 1 / 0.1234567891234567 = 8.100000065610... (independent decimal.js check): a float would not give this tail
    expect(asMap(result.pairs)['USD>THB']).toBe('0.12345679');
    expect(asMap(result.pairs)['THB>USD']).toBe('8.10000007');
  });
});
