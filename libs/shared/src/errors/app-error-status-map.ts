const UNMAPPED_DEFAULT_STATUS = 422;

/**
 * HTTP status per AppError code (backend-coding-standards 5.2).
 *
 * Every AppError code must appear here. The 422 default is a safety net, not a policy: an
 * unmapped code reaches the client as a validation failure, which is wrong for a server fault.
 * Modules extend this map in the same commit that adds an error code.
 */
export const APP_ERROR_STATUS_MAP: Readonly<Record<string, number>> = {
  // shared
  NOT_FOUND: 404,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  FORBIDDEN_OPERATION: 403,
  TOO_MANY_REQUESTS: 429,
  CONFLICT: 409,
  UNPROCESSABLE: 422,
  INVALID_CURSOR: 400,
  EMAIL_NOT_VERIFIED: 403,
  SELLER_NOT_APPROVED: 403,
  SELLER_SUSPENDED: 403,
  SERVICE_UNAVAILABLE: 503,
  // identity (api-design/auth.md): the 403s that tell a client why a correct password was still refused
  ACCOUNT_SUSPENDED: 403,
  PORTAL_MISMATCH: 403,
  // module codes named by the spec
  PRODUCT_NOT_FOUND: 404,
  CATEGORY_NOT_FOUND: 404,
  OFFER_NOT_FOUND: 404,
  CURRENCY_NOT_SUPPORTED: 422, // the buyer asked for a display currency sellers cannot price in (api-design/pricing.md)
  NO_ACTIVE_PRICE: 422, // the offer has no live LIST row, so no effective price exists (api-design/pricing.md)
  INSUFFICIENT_INVENTORY: 409,
  CART_ITEM_NOT_FOUND: 404, // an item that is absent or in another buyer's cart (api-design/cart.md)
  INSUFFICIENT_STOCK: 422, // cart add/update beyond live available_qty; the stored quantity is unchanged (api-design/cart.md)
  CART_LIMIT_REACHED: 422, // a 51st distinct offer (api-design/cart.md, US-B-06)
  CURRENCY_SCALE_UNAVAILABLE: 500, // server fault, not a validation failure (coding standards 3.2)
  OUTBOX_TRANSACTION_REQUIRED: 500, // calling module's fault: append outside a transaction (US-P-10)
  EVENT_SCHEMA_MISSING: 500, // a topic has no registered schema: relay-side, never the caller's
  EVENT_INFRASTRUCTURE_UNAVAILABLE: 500, // relay dependency down; the row is fine and keeps its attempts
  EVENT_SERIALIZATION_FAILED: 500, // relay cannot Avro-encode a row; server side, never the caller's
  OBJECT_STORAGE_ERROR: 500, // MinIO call failed; callers map reason not_found to their own 404
};

/** True when the code has an explicit entry. Own-property check: `constructor` is not a code. */
export function isMappedAppErrorCode(code: string): boolean {
  return Object.hasOwn(APP_ERROR_STATUS_MAP, code);
}

export function statusForAppErrorCode(code: string): number {
  const status = Object.hasOwn(APP_ERROR_STATUS_MAP, code) ? APP_ERROR_STATUS_MAP[code] : undefined;
  return status ?? UNMAPPED_DEFAULT_STATUS;
}
