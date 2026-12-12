/** The currencies buyers may be shown (the seller-price allowlist, ADR-0019). */
export const SUPPORTED_DISPLAY_CURRENCIES: readonly string[] = ['USD', 'THB', 'JPY', 'SGD'];
export const AUTO_FALLBACK_CURRENCY = 'USD';

const CURRENCY_BY_REGION: Readonly<Record<string, string>> = { US: 'USD', TH: 'THB', JP: 'JPY', SG: 'SGD' };
/** A bare language takes the region it is overwhelmingly spoken in. Any other bare language has none. */
const LIKELY_REGION_BY_LANGUAGE: Readonly<Record<string, string>> = { en: 'US', th: 'TH', ja: 'JP' };

interface Range {
  tag: string;
  q: number;
}

function parseRanges(header: string): Range[] {
  const ranges: Range[] = [];
  for (const part of header.split(',')) {
    const [rawTag, ...params] = part.split(';').map((s) => s.trim());
    if (rawTag === undefined || rawTag === '' || rawTag === '*') {
      continue;
    }
    let q = 1;
    for (const param of params) {
      const match = /^q=(\d(?:\.\d{0,3})?)$/i.exec(param);
      if (match?.[1] !== undefined) {
        q = Number(match[1]);
      }
    }
    if (q > 0 && q <= 1) {
      ranges.push({ tag: rawTag, q });
    }
  }
  // Array.prototype.sort is stable, so ties keep header order.
  return ranges.sort((a, b) => b.q - a.q);
}

function regionOf(tag: string): string | null {
  const [language, ...rest] = tag.split('-');
  const region = rest.find((subtag) => /^[A-Za-z]{2}$/.test(subtag));
  if (region !== undefined) {
    return region.toUpperCase();
  }
  return LIKELY_REGION_BY_LANGUAGE[(language ?? '').toLowerCase()] ?? null;
}

/**
 * The "Auto" display currency (ADR-0011, ADR-0019): the currency of the highest-q `Accept-Language`
 * locale, `USD` for no header, no region, or a region outside USD, THB, JPY, SGD. A lower-ranked locale is
 * never consulted, so `en-GB, th;q=0.8` resolves from `en-GB` (GB has no V1 currency, so USD).
 */
export function resolveAutoCurrency(acceptLanguage: string | undefined): string {
  if (acceptLanguage === undefined) {
    return AUTO_FALLBACK_CURRENCY;
  }
  const top = parseRanges(acceptLanguage)[0];
  if (top === undefined) {
    return AUTO_FALLBACK_CURRENCY;
  }
  const region = regionOf(top.tag);
  return (region === null ? undefined : CURRENCY_BY_REGION[region]) ?? AUTO_FALLBACK_CURRENCY;
}
