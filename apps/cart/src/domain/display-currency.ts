import { resolveAutoCurrency, SUPPORTED_DISPLAY_CURRENCIES } from '@lib/shared';

/**
 * cart.md "Display currency": `identity.user.preferred_currency`; NULL is Auto (ADR-0011), resolved by the one shared rule
 * (`resolveAutoCurrency`, libs/shared, also used by catalog). A stored value outside the four V1 currencies (it cannot be set
 * through the API, but a row can predate a de-listing) is treated as Auto rather than failing the whole cart.
 */
export function resolveDisplayCurrency(preferred: string | null, acceptLanguage: string | undefined): string {
  return preferred !== null && SUPPORTED_DISPLAY_CURRENCIES.includes(preferred) ? preferred : resolveAutoCurrency(acceptLanguage);
}
