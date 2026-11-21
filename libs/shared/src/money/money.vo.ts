import Decimal from 'decimal.js';

const CURRENCY_PATTERN = /^[A-Z]{3}$/;
/** Plain decimal text only: Decimal also parses 0x10, 0b1, 1e3 and NaN, none of which is an amount. */
const DECIMAL_STRING = /^-?\d+(\.\d+)?$/;
const STORAGE_SCALE = 4;

/** Rounding can leave "-0.00"; an amount has no negative zero on the wire or in storage. */
function unsignedZero(text: string): string {
  return /^-0(\.0+)?$/.test(text) ? text.slice(1) : text;
}

/**
 * Monetary value: a decimal amount plus an ISO 4217 code.
 *
 * Never built from a JS number. Rendering goes through `toWire(scale)` (ADR-0018), which
 * rounds half-up (ADR-0008) once, at the boundary. The global Decimal rounding mode is never
 * changed: the 4 dp storage paths rely on the library default.
 */
export class Money {
  readonly amount: Decimal;
  readonly currency: string;

  private constructor(amount: Decimal, currency: string) {
    this.amount = amount;
    this.currency = currency;
  }

  static of(amount: string | Decimal, currency: string): Money {
    // The type forbids number; this guards callers that reach us through untyped JSON.
    if (typeof amount !== 'string' && !Decimal.isDecimal(amount)) {
      throw new TypeError('Money amount must be a decimal string or Decimal, never a number.');
    }
    if (!CURRENCY_PATTERN.test(currency)) {
      throw new TypeError(`Invalid ISO 4217 currency code: ${String(currency)}`);
    }
    if (typeof amount === 'string' && !DECIMAL_STRING.test(amount)) {
      throw new TypeError('Money amount must be a plain decimal string.');
    }
    const value = new Decimal(amount);
    if (!value.isFinite()) {
      throw new TypeError('Money amount must be finite.');
    }
    return new Money(value, currency);
  }

  static zero(currency: string): Money {
    return Money.of('0', currency);
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.amount.plus(other.amount), this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.amount.minus(other.amount), this.currency);
  }

  multiply(factor: string | Decimal): Money {
    return new Money(this.amount.mul(factor), this.currency);
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.amount.eq(other.amount);
  }

  compareTo(other: Money): -1 | 0 | 1 {
    this.assertSameCurrency(other);
    return this.amount.comparedTo(other.amount) as -1 | 0 | 1;
  }

  isNegative(): boolean {
    return this.amount.isNegative() && !this.amount.isZero();
  }

  /** Storage form for NUMERIC(19,4) columns and event payloads (4 dp, half-up). */
  toStorage(): string {
    return unsignedZero(this.amount.toFixed(STORAGE_SCALE, Decimal.ROUND_HALF_UP));
  }

  /**
   * API form. `scale` is required and comes from the currency's `minor_unit_scale` (ADR-0008):
   * a default would emit "1000.00" for JPY. Not named toJSON, which JSON.stringify would
   * call with the property key (ADR-0018).
   */
  toWire(scale: number): string {
    if (!Number.isInteger(scale) || scale < 0 || scale > STORAGE_SCALE) {
      throw new RangeError(`Invalid currency scale: ${String(scale)}`);
    }
    return unsignedZero(this.amount.toFixed(scale, Decimal.ROUND_HALF_UP));
  }

  /**
   * Deliberately throws: a Money inside a JSON.stringify call would otherwise be rendered
   * without a scale (ADR-0018). Callers must name `toWire(scale)`.
   */
  toJSON(): never {
    throw new Error('Money.toJSON() must not be called directly. Use Money.toWire(scale).');
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new Error(`Currency mismatch: ${this.currency} vs ${other.currency}`);
    }
  }
}
