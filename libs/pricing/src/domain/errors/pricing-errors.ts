import { AppError } from '@lib/shared';

/** The offer does not exist, is not ACTIVE, or its id is not a UUID: all one 404 (api-design/pricing.md). */
export class OfferNotFoundError extends AppError {
  readonly code = 'OFFER_NOT_FOUND';

  constructor(offerId: string) {
    super('Offer not found', { offerId });
  }
}

/** The requested display currency is not one a seller may price in (USD, THB, JPY, SGD in V1). */
export class CurrencyNotSupportedError extends AppError {
  readonly code = 'CURRENCY_NOT_SUPPORTED';

  constructor(currency: string) {
    super('Currency not supported', { currency });
  }
}

/** An offer with no live LIST row has no effective price: LIST is the fallback price type. */
export class NoActivePriceError extends AppError {
  readonly code = 'NO_ACTIVE_PRICE';

  constructor(offerId: string) {
    super('No active price available for this offer', { offerId });
  }
}

/**
 * A server fault, not a validation failure: the offer's own currency has no `pricing.currency` row, so
 * its amount cannot be rendered. The client message stays generic; the diagnosis rides in `context`,
 * which the exception filter logs and never returns (backend-coding-standards 3.2 and 5.2).
 */
export class CurrencyScaleUnavailableError extends AppError {
  readonly code = 'CURRENCY_SCALE_UNAVAILABLE';

  constructor(currencyCode: string) {
    super('Currency configuration is unavailable. Please try again later.', {
      currencyCode,
      diagnosis: 'pricing.currency has no row for an offer currency',
    });
  }
}

/**
 * The FX provider could not give a usable quote (network, timeout, 429, non-2xx, wrong shape, bad rate).
 * `reason` is a short machine tag; the message never carries the URL, which could hold a key.
 */
export class FxProviderError extends AppError {
  readonly code = 'FX_PROVIDER_ERROR';

  readonly reason: string;

  readonly status: number | undefined;

  constructor(reason: string, status?: number) {
    super(`FX provider failed: ${reason}`, { reason, status });
    this.reason = reason;
    this.status = status;
  }
}
