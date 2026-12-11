/**
 * DEV ONLY seed support. Native-currency list prices for the four V1 seller currencies.
 *
 * The fixture carries one USD reference price per product. Each seller's offer is priced in the
 * seller's native currency from fixed, documented conversion factors (NOT live FX: the seed must be
 * reproducible), rounded to a price-like step and rendered at the currency's minor-unit scale
 * (pricing.currency.minor_unit_scale: JPY 0, the rest 2). All arithmetic is decimal.js; amounts are
 * strings throughout.
 */
import Decimal from 'decimal.js';

import { Money } from '../../../libs/shared';

export const V1_CURRENCIES = ['USD', 'THB', 'JPY', 'SGD'] as const;
export type SeedCurrency = (typeof V1_CURRENCIES)[number];

export const MINOR_UNIT_SCALE: Readonly<Record<SeedCurrency, number>> = { USD: 2, THB: 2, JPY: 0, SGD: 2 };

/** Authoring factors from the USD reference price. Fixed on purpose. */
const FROM_USD: Readonly<Record<SeedCurrency, string>> = { USD: '1', THB: '36', JPY: '150', SGD: '1.35' };

/** Shelf-price rounding step per currency: whole baht, ten yen, one cent. */
const STEP: Readonly<Record<SeedCurrency, string>> = { USD: '0.01', THB: '1', JPY: '10', SGD: '0.01' };

/** The SALE price is this share of LIST. */
const SALE_FACTOR = '0.85';

export function isSeedCurrency(value: string): value is SeedCurrency {
  return (V1_CURRENCIES as readonly string[]).includes(value);
}

function quantize(value: Decimal, currency: SeedCurrency): Decimal {
  return value.div(STEP[currency]).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).mul(STEP[currency]);
}

function toStorage(value: Decimal, currency: SeedCurrency): string {
  return Money.of(value, currency).toStorage();
}

/** `usdReference` is a plain decimal string ("89.99"). Returns NUMERIC(19,4) text, e.g. "13500.0000" for JPY. */
export function listAmountFor(usdReference: string, currency: SeedCurrency): string {
  const converted = new Decimal(usdReference).mul(FROM_USD[currency]);
  const quantized = quantize(converted, currency);
  if (!quantized.isPositive() || quantized.isZero()) {
    throw new RangeError(`Price ${usdReference} USD rounds to zero in ${currency}.`);
  }
  return toStorage(quantized, currency);
}

/** SALE amount for a LIST amount (storage text); always strictly below LIST. */
export function saleAmountFor(listStorage: string, currency: SeedCurrency): string {
  const list = new Decimal(listStorage);
  let sale = quantize(list.mul(SALE_FACTOR), currency);
  if (sale.gte(list)) {
    sale = list.minus(STEP[currency]);
  }
  if (sale.lte(0)) {
    throw new RangeError(`List amount ${listStorage} ${currency} is too small for a SALE price.`);
  }
  return toStorage(sale, currency);
}

/** The amount at the currency's minor-unit scale ("13500" for JPY, "89.99" for USD), as the API shows it. */
export function wireAmount(storage: string, currency: SeedCurrency): string {
  return Money.of(storage, currency).toWire(MINOR_UNIT_SCALE[currency]);
}

/** True when the amount carries no fractional digit beyond the currency's minor-unit scale. */
export function fitsScale(storage: string, currency: SeedCurrency): boolean {
  return new Decimal(storage).decimalPlaces() <= MINOR_UNIT_SCALE[currency];
}

/** Converts a storage amount between V1 currencies with the fixed authoring factors, at the target's minor-unit scale. */
export function convertAmount(storage: string, from: SeedCurrency, to: SeedCurrency): string {
  if (from === to) {
    return storage;
  }
  const inUsd = new Decimal(storage).div(FROM_USD[from]);
  const target = inUsd.mul(FROM_USD[to]).toDecimalPlaces(MINOR_UNIT_SCALE[to], Decimal.ROUND_HALF_UP);
  return toStorage(target, to);
}
