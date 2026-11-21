import Decimal from 'decimal.js';

import { Money } from './money.vo';

describe('Money', () => {
  describe('add', () => {
    it('should not lose precision when adding 0.1 and 0.2 (US-P-04)', () => {
      const sum = Money.of('0.1', 'USD').add(Money.of('0.2', 'USD'));

      expect(sum.toWire(2)).toBe('0.30');
      expect(sum.amount.toString()).toBe('0.3');
    });

    it('should throw when the currencies differ', () => {
      expect(() => Money.of('1', 'USD').add(Money.of('1', 'THB'))).toThrow('Currency mismatch');
    });
  });

  describe('subtract and compare', () => {
    it('should subtract exactly and flag negatives', () => {
      const diff = Money.of('0.3', 'USD').subtract(Money.of('0.1', 'USD')).subtract(Money.of('0.2', 'USD'));

      expect(diff.toWire(2)).toBe('0.00');
      expect(diff.isNegative()).toBe(false);
      expect(Money.of('1', 'USD').subtract(Money.of('2', 'USD')).isNegative()).toBe(true);
    });

    it('should compare within one currency and reject across currencies', () => {
      expect(Money.of('2', 'USD').compareTo(Money.of('1', 'USD'))).toBe(1);
      expect(Money.of('1', 'USD').compareTo(Money.of('1.0', 'USD'))).toBe(0);
      expect(() => Money.of('1', 'USD').compareTo(Money.of('1', 'JPY'))).toThrow('Currency mismatch');
      expect(Money.of('1', 'USD').equals(Money.of('1.00', 'USD'))).toBe(true);
      expect(Money.of('1', 'USD').equals(Money.of('1', 'JPY'))).toBe(false);
    });
  });

  describe('multiply', () => {
    it('should multiply by a quantity without float error', () => {
      expect(Money.of('19.99', 'USD').multiply(new Decimal(3)).toWire(2)).toBe('59.97');
    });

    it('should apply an FX rate at 8 decimal places', () => {
      const thb = Money.of('100.00', 'USD').multiply('33.12345678');

      expect(thb.toStorage()).toBe('3312.3457');
    });
  });

  describe('toWire', () => {
    it('should render JPY at scale 0 with no decimal point', () => {
      expect(Money.of('1000', 'JPY').toWire(0)).toBe('1000');
    });

    it('should render USD at scale 2 and BHD at scale 3', () => {
      expect(Money.of('99.9', 'USD').toWire(2)).toBe('99.90');
      expect(Money.of('9.9999', 'BHD').toWire(3)).toBe('10.000');
    });

    it.each([
      ['0.5', 0, '1'],
      ['1.5', 0, '2'],
      ['2.5', 0, '3'],
      ['1500.5', 0, '1501'],
      ['1.005', 2, '1.01'],
      ['1234.565', 2, '1234.57'],
      ['1.004', 2, '1.00'],
      ['-0.5', 0, '-1'],
      ['-1.005', 2, '-1.01'],
    ])('should round %s at scale %i half-up (ties away from zero) to %s (ADR-0008)', (amount, scale, expected) => {
      expect(Money.of(amount, 'XXX').toWire(scale)).toBe(expected);
    });

    it('should not change the global Decimal rounding mode', () => {
      Money.of('2.5', 'USD').toWire(0);

      expect(Decimal.rounding).toBe(Decimal.ROUND_HALF_UP);
    });

    it.each([-1, 5, 1.5, Number.NaN])('should reject invalid scale %p', (scale) => {
      expect(() => Money.of('1', 'USD').toWire(scale)).toThrow(RangeError);
    });
  });

  describe('negative zero', () => {
    it.each([
      ['-0.001', 2, '0.00'],
      ['-0.4', 0, '0'],
      ['-0.00001', 4, '0.0000'],
      ['-0', 2, '0.00'],
    ])('should render %s at scale %i as the unsigned %s', (amount, scale, expected) => {
      expect(Money.of(amount, 'USD').toWire(scale)).toBe(expected);
    });

    it('should not emit -0.0000 in storage form', () => {
      expect(Money.of('-0.00001', 'USD').toStorage()).toBe('0.0000');
    });

    it('should still render a real negative amount with its sign', () => {
      expect(Money.of('-0.01', 'USD').toWire(2)).toBe('-0.01');
    });
  });

  describe('toStorage', () => {
    it('should render 4 fractional digits', () => {
      expect(Money.of('1', 'JPY').toStorage()).toBe('1.0000');
      expect(Money.of('0.00005', 'USD').toStorage()).toBe('0.0001');
    });
  });

  describe('toJSON (ADR-0018)', () => {
    it('should throw so an unrendered amount cannot reach a response or log', () => {
      expect(() => JSON.stringify({ total: Money.of('1', 'USD') })).toThrow('Money.toWire(scale)');
    });
  });

  describe('of', () => {
    it('should reject a JS number at runtime', () => {
      expect(() => Money.of(9.99 as unknown as string, 'USD')).toThrow(TypeError);
    });

    it('should reject malformed currency codes and non-finite amounts', () => {
      expect(() => Money.of('1', 'usd')).toThrow('Invalid ISO 4217');
      expect(() => Money.of('Infinity', 'USD')).toThrow('plain decimal');
      expect(() => Money.of(new Decimal('Infinity'), 'USD')).toThrow('finite');
      expect(() => Money.of('abc', 'USD')).toThrow();
    });

    it.each(['0x10', '0b1', '1e3', '1E3', 'NaN', '+1', ' 1', '1 ', '.5', '5.', '1_000', ''])(
      'should reject the non-decimal string %p',
      (text) => {
        expect(() => Money.of(text, 'USD')).toThrow();
      },
    );

    it('should accept plain signed decimals', () => {
      expect(Money.of('-12.5', 'USD').toWire(2)).toBe('-12.50');
      expect(Money.of('0', 'USD').toWire(2)).toBe('0.00');
    });

    it('should build zero and accept Decimal', () => {
      expect(Money.zero('THB').toWire(2)).toBe('0.00');
      expect(Money.of(new Decimal('1.5'), 'USD').toWire(2)).toBe('1.50');
    });
  });
});
