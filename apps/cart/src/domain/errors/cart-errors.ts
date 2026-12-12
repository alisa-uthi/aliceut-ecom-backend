import { AppError } from '@lib/shared';

/** The offer does not exist, is not ACTIVE, has no live price, or its seller is not eligible: all one 404 (cart.md "Add item"). */
export class OfferNotFoundError extends AppError {
  readonly code = 'OFFER_NOT_FOUND';

  constructor(offerId: string) {
    super('Offer not found or inactive', { offerId });
  }
}

/** The cart item does not exist, or belongs to another buyer's cart, or its id is not a UUID: one 404, so ids cannot be probed. */
export class CartItemNotFoundError extends AppError {
  readonly code = 'CART_ITEM_NOT_FOUND';

  constructor(cartItemId: string) {
    super('Cart item not found', { cartItemId });
  }
}

/** The resulting quantity would exceed live `available_qty`. The stored quantity is left unchanged. */
export class InsufficientStockError extends AppError {
  readonly code = 'INSUFFICIENT_STOCK';

  constructor(available: number) {
    super(`Only ${String(Math.max(available, 0))} available.`, { available });
  }
}

/** A 51st distinct offer (US-B-06). */
export class CartLimitReachedError extends AppError {
  readonly code = 'CART_LIMIT_REACHED';

  constructor() {
    super('Cart limit reached. Remove an item to continue.');
  }
}
