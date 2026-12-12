export interface CartRecord {
  id: string;
  updatedAt: Date;
}

export interface CartItemRecord {
  id: string;
  offerId: string;
  quantity: number;
}

/**
 * The writes of one buyer's cart, valid only inside `withUserLock`. The lock serialises every mutation of that buyer's
 * cart (add, set, merge, remove, clear), so what `items()` returned cannot change before the writes that depend on it.
 */
export interface ICartTransaction {
  /** The buyer's items as they are now, in creation order. Empty when the buyer has no cart row yet. */
  items(): Promise<CartItemRecord[]>;
  /** INSERT ... ON CONFLICT (cart_id, offer_id) DO UPDATE quantity = quantity + qty. Creates the cart row on first use. */
  addQuantity(offerId: string, quantity: number): Promise<void>;
  /**
   * ONE statement: INSERT ... SELECT FROM unnest(offers, quantities) ON CONFLICT (cart_id, offer_id) DO UPDATE quantity =
   * EXCLUDED.quantity. Creates the cart row on first use. An empty list is a no-op (no cart is created).
   */
  setQuantities(writes: ReadonlyArray<{ offerId: string; quantity: number }>): Promise<void>;
  /** Sets the quantity of one of this buyer's items and bumps the cart's updated_at in the same statement. False when no such item exists in this buyer's cart. */
  setQuantityById(itemId: string, quantity: number): Promise<boolean>;
  /** Deletes one of this buyer's items and bumps the cart's updated_at in the same statement. False when no such item exists in this buyer's cart. */
  deleteItem(itemId: string): Promise<boolean>;
  /** Deletes every item of this buyer's cart and bumps updated_at in the same statement. A buyer with no cart is a no-op. */
  deleteAll(): Promise<void>;
}

/** Reads and writes of the cart schema only. Offers, prices, stock and sellers come through libs/contracts. */
export interface ICartRepository {
  /**
   * The buyer's cart row, created on first use. NEVER writes an existing row: `INSERT ... ON CONFLICT (user_id) DO NOTHING`, then a
   * SELECT (a second statement, so a concurrent first call's committed row is visible). This is the read path of GET /cart.
   */
  getOrCreateCart(userId: string): Promise<CartRecord>;
  findItems(cartId: string): Promise<CartItemRecord[]>;
  /** An item by id, only when it is in this buyer's cart: another buyer's item is null, never an error. */
  findItem(userId: string, itemId: string): Promise<CartItemRecord | null>;
  /**
   * One Postgres transaction holding a per-buyer lock for its duration. A thrown error rolls everything back and releases the lock.
   * The wait for the lock is bounded (`CART_LOCK_TIMEOUT_MS`) and so is the number of in-flight mutations per buyer
   * (`CART_USER_MAX_INFLIGHT`); both surface as a ServiceBusyError (503 with Retry-After).
   */
  withUserLock<T>(userId: string, work: (tx: ICartTransaction) => Promise<T>): Promise<T>;
}

export const CART_REPOSITORY = Symbol('ICartRepository');
