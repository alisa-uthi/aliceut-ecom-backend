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
  CONFLICT: 409,
  UNPROCESSABLE: 422,
  INVALID_CURSOR: 400,
  EMAIL_NOT_VERIFIED: 403,
  SELLER_NOT_APPROVED: 403,
  SELLER_SUSPENDED: 403,
  // module codes named by the spec
  PRODUCT_NOT_FOUND: 404,
  OFFER_NOT_FOUND: 404,
  INSUFFICIENT_INVENTORY: 409,
  CURRENCY_SCALE_UNAVAILABLE: 500, // server fault, not a validation failure (coding standards 3.2)
};

export function statusForAppErrorCode(code: string): number {
  return APP_ERROR_STATUS_MAP[code] ?? UNMAPPED_DEFAULT_STATUS;
}
