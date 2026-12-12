import { Inject, Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { ServiceBusyError } from '@lib/shared';

import { CART_OPTIONS, type CartOptions } from '../config/cart.options';
import { InflightLimiter } from '../domain/inflight-limiter';
import type { CartItemRecord, CartRecord, ICartRepository, ICartTransaction } from '../domain/repositories/cart.repository.interface';

interface ItemRow {
  id: string;
  offer_id: string;
  quantity: number;
}

const toItem = (r: ItemRow): CartItemRecord => ({ id: r.id, offerId: r.offer_id, quantity: r.quantity });

/** SQLSTATE lock_not_available: `SET LOCAL lock_timeout` expired while waiting for the advisory lock. */
const LOCK_NOT_AVAILABLE = '55P03';
const BUSY_RETRY_AFTER_SECONDS = 1;

const isLockTimeout = (error: unknown): boolean => {
  const e = error as { code?: unknown; driverError?: { code?: unknown } } | null;
  return e?.code === LOCK_NOT_AVAILABLE || e?.driverError?.code === LOCK_NOT_AVAILABLE;
};

/** First write of a buyer: creates the cart row, or touches `updated_at` of the existing one. Only used inside the lock. */
const UPSERT_CART_TOUCH = `INSERT INTO cart.cart (user_id, created_at, updated_at) VALUES ($1, now(), now())
  ON CONFLICT (user_id) DO UPDATE SET updated_at = now() RETURNING id`;

class CartTransaction implements ICartTransaction {
  private cartId: string | undefined;

  constructor(
    private readonly manager: EntityManager,
    private readonly userId: string,
  ) {}

  async items(): Promise<CartItemRecord[]> {
    const rows = await this.manager.query<ItemRow[]>(
      `SELECT i.id, i.offer_id, i.quantity FROM cart.cart_item i JOIN cart.cart c ON c.id = i.cart_id WHERE c.user_id = $1 ORDER BY i.created_at, i.id`,
      [this.userId],
    );
    return rows.map(toItem);
  }

  /** Creates the cart row on first write and touches `updated_at`; once per transaction. */
  private async ensureCart(): Promise<string> {
    if (this.cartId === undefined) {
      const rows = await this.manager.query<Array<{ id: string }>>(UPSERT_CART_TOUCH, [this.userId]);
      this.cartId = rows[0]?.id;
    }
    if (this.cartId === undefined) {
      throw new Error('cart upsert returned no row');
    }
    return this.cartId;
  }

  async addQuantity(offerId: string, quantity: number): Promise<void> {
    const cartId = await this.ensureCart();
    await this.manager.query(
      `INSERT INTO cart.cart_item (cart_id, offer_id, quantity, created_at, updated_at) VALUES ($1, $2, $3, now(), now())
       ON CONFLICT (cart_id, offer_id) DO UPDATE SET quantity = cart_item.quantity + EXCLUDED.quantity, updated_at = now()`,
      [cartId, offerId, quantity],
    );
  }

  async setQuantities(writes: ReadonlyArray<{ offerId: string; quantity: number }>): Promise<void> {
    if (writes.length === 0) {
      return;
    }
    const cartId = await this.ensureCart();
    // One statement for every line of the merge: the whole batch is one round trip and one atomic write.
    await this.manager.query(
      `INSERT INTO cart.cart_item (cart_id, offer_id, quantity, created_at, updated_at)
       SELECT $1::uuid, w.offer_id, w.quantity, now(), now() FROM unnest($2::uuid[], $3::int[]) AS w(offer_id, quantity)
       ON CONFLICT (cart_id, offer_id) DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = now()`,
      [cartId, writes.map((w) => w.offerId), writes.map((w) => w.quantity)],
    );
  }

  async setQuantityById(itemId: string, quantity: number): Promise<boolean> {
    // One statement: the item update and the cart's updated_at bump. The CTE SELECT makes the TypeORM Postgres driver return
    // plain rows (a bare UPDATE/DELETE ... RETURNING comes back as `[rows, affectedCount]`, so `length` would never be 0).
    const rows = await this.manager.query<Array<{ id: string }>>(
      `WITH u AS (UPDATE cart.cart_item i SET quantity = $3, updated_at = now() FROM cart.cart c
                   WHERE i.id = $1 AND i.cart_id = c.id AND c.user_id = $2 RETURNING i.id, i.cart_id),
            t AS (UPDATE cart.cart SET updated_at = now() WHERE id IN (SELECT cart_id FROM u))
       SELECT id FROM u`,
      [itemId, this.userId, quantity],
    );
    return rows.length > 0;
  }

  async deleteItem(itemId: string): Promise<boolean> {
    const rows = await this.manager.query<Array<{ id: string }>>(
      `WITH d AS (DELETE FROM cart.cart_item i USING cart.cart c WHERE i.id = $1 AND i.cart_id = c.id AND c.user_id = $2 RETURNING i.id, i.cart_id),
            t AS (UPDATE cart.cart SET updated_at = now() WHERE id IN (SELECT cart_id FROM d))
       SELECT id FROM d`,
      [itemId, this.userId],
    );
    return rows.length > 0;
  }

  async deleteAll(): Promise<void> {
    await this.manager.query(
      `WITH c AS (SELECT id FROM cart.cart WHERE user_id = $1),
            d AS (DELETE FROM cart.cart_item WHERE cart_id IN (SELECT id FROM c))
       UPDATE cart.cart SET updated_at = now() WHERE id IN (SELECT id FROM c)`,
      [this.userId],
    );
  }
}

/**
 * Explicit SQL on the cart schema only (CLAUDE.md: one schema per domain, no cross-schema joins). No entity is registered:
 * the schema comes from the raw-SQL migrations and every value is a bound parameter. No price is read or written here.
 */
@Injectable()
export class CartTypeOrmRepository implements ICartRepository {
  private readonly inflight: InflightLimiter;

  constructor(
    private readonly dataSource: DataSource,
    @Inject(CART_OPTIONS) private readonly options: CartOptions,
  ) {
    this.inflight = new InflightLimiter(options.userMaxInflight);
  }

  /** Read path: never writes an existing row (no `DO UPDATE`), so GET /cart takes no row lock and dirties no tuple. */
  async getOrCreateCart(userId: string): Promise<CartRecord> {
    await this.dataSource.query('INSERT INTO cart.cart (user_id, created_at, updated_at) VALUES ($1, now(), now()) ON CONFLICT (user_id) DO NOTHING', [userId]);
    const rows = await this.dataSource.query<Array<{ id: string; updated_at: Date }>>('SELECT id, updated_at FROM cart.cart WHERE user_id = $1', [userId]);
    const row = rows[0];
    if (row === undefined) {
      throw new Error('cart row missing after insert');
    }
    return { id: row.id, updatedAt: row.updated_at };
  }

  async findItems(cartId: string): Promise<CartItemRecord[]> {
    const rows = await this.dataSource.query<ItemRow[]>('SELECT id, offer_id, quantity FROM cart.cart_item WHERE cart_id = $1 ORDER BY created_at, id', [cartId]);
    return rows.map(toItem);
  }

  async findItem(userId: string, itemId: string): Promise<CartItemRecord | null> {
    const rows = await this.dataSource.query<ItemRow[]>(
      'SELECT i.id, i.offer_id, i.quantity FROM cart.cart_item i JOIN cart.cart c ON c.id = i.cart_id WHERE i.id = $1 AND c.user_id = $2',
      [itemId, userId],
    );
    const row = rows[0];
    return row === undefined ? null : toItem(row);
  }

  async withUserLock<T>(userId: string, work: (tx: ICartTransaction) => Promise<T>): Promise<T> {
    const release = this.inflight.tryAcquire(userId);
    if (release === null) {
      throw new ServiceBusyError(BUSY_RETRY_AFTER_SECONDS);
    }
    try {
      return await this.dataSource.transaction(async (manager) => {
        // Bounded wait: past it Postgres raises 55P03 and the request is a 503 with Retry-After, never a pinned connection.
        // `SET LOCAL` takes no bind parameters; the value is a validated integer from the env schema, never request input.
        await manager.query(`SET LOCAL lock_timeout = ${String(Math.trunc(this.options.lockTimeoutMs))}`);
        // Transaction-scoped advisory lock keyed on the buyer: serialises that buyer's mutations without needing a cart row
        // to lock (a first add has none yet). A hash collision between two buyers only makes them wait for each other.
        await manager.query("SELECT pg_advisory_xact_lock(hashtextextended('cart:' || $1::text, 0))", [userId]);
        return work(new CartTransaction(manager, userId));
      });
    } catch (error) {
      if (isLockTimeout(error)) {
        throw new ServiceBusyError(BUSY_RETRY_AFTER_SECONDS);
      }
      throw error;
    } finally {
      release();
    }
  }
}
