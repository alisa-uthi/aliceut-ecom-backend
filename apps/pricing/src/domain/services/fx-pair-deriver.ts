import Decimal from 'decimal.js';

/**
 * The V1 seller currencies (BRD 12). `libs/search` holds the same list as SUPPORTED_CURRENCIES but does not
 * export it through its barrel and a cross-lib deep import is forbidden, so pricing keeps its own copy here.
 */
export const FX_CURRENCIES = ['USD', 'THB', 'JPY', 'SGD'] as const;

export const FX_RATE_SCALE = 8;

export interface UsdQuoteInput {
  asOf: Date;
  /** USD-based rates as decimal strings; `USD` may be present and is ignored. */
  rates: Readonly<Record<string, string>>;
}

export interface DerivedPair {
  base: string;
  quote: string;
  /** Exactly 8 fractional digits. */
  rate: string;
}

export interface DerivedPairs {
  pairs: DerivedPair[];
  /** Currencies left out because the quote lacks them or carries a non-positive or malformed rate. */
  skipped: string[];
}

const PLAIN_DECIMAL = /^\d+(\.\d+)?$/;

// Wider than any provider rate needs: every division is rounded once, at the end, to 8 dp.
const Dec = Decimal.clone({ precision: 60, rounding: Decimal.ROUND_HALF_UP });

function parsePositive(raw: string | undefined): Decimal | undefined {
  if (raw === undefined || !PLAIN_DECIMAL.test(raw)) return undefined;
  const value = new Dec(raw);
  return value.gt(0) ? value : undefined;
}

/** ADR-0016: USD to Q is the provider rate; B to USD is 1/(USD to B); B to Q is (USD to Q)/(USD to B). */
export function deriveFxPairs(input: UsdQuoteInput): DerivedPairs {
  const usdTo = new Map<string, Decimal>([['USD', new Dec(1)]]);
  const skipped: string[] = [];
  for (const code of FX_CURRENCIES) {
    if (code === 'USD') continue;
    const value = parsePositive(input.rates[code]);
    if (value === undefined) skipped.push(code);
    else usdTo.set(code, value);
  }

  const pairs: DerivedPair[] = [];
  for (const base of FX_CURRENCIES) {
    const baseRate = usdTo.get(base);
    if (baseRate === undefined) continue;
    for (const quote of FX_CURRENCIES) {
      const quoteRate = usdTo.get(quote);
      if (quote === base || quoteRate === undefined) continue;
      pairs.push({ base, quote, rate: quoteRate.div(baseRate).toDecimalPlaces(FX_RATE_SCALE, Decimal.ROUND_HALF_UP).toFixed(FX_RATE_SCALE) });
    }
  }
  return { pairs, skipped };
}
