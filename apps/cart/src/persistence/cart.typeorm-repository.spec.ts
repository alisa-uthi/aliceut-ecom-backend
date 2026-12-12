import type { DataSource, EntityManager } from 'typeorm';

import { ServiceBusyError } from '@lib/shared';

import { CartTypeOrmRepository } from './cart.typeorm-repository';

const USER = '019b0000-0000-7000-8000-000000000001';
const CART = '019b0000-0000-7000-8000-000000000002';
const ITEM = '019b0000-0000-7000-8000-000000000051';
const OFFER = '019b0000-0000-7000-8000-000000000041';
const OFFER2 = '019b0000-0000-7000-8000-000000000042';

function build(rows: unknown[] | ((sql: string) => unknown[] | Promise<unknown[]>), options = { userMaxInflight: 3, lockTimeoutMs: 2000 }): { repository: CartTypeOrmRepository; query: jest.Mock } {
  const query = jest.fn().mockImplementation((sql: string) => Promise.resolve(typeof rows === 'function' ? rows(sql) : rows));
  const manager = { query } as unknown as EntityManager;
  const dataSource = {
    query,
    transaction: (work: (m: EntityManager) => Promise<unknown>) => work(manager),
  } as unknown as DataSource;
  return { repository: new CartTypeOrmRepository(dataSource, options), query };
}

const sqlOf = (query: jest.Mock, i: number): string => String(query.mock.calls[i]?.[0]);
const allSql = (query: jest.Mock): string[] => query.mock.calls.map((c: unknown[]) => String(c[0]));

/** The SQL runs against real Postgres in apps/api/test/cart.integration.spec.ts; these pin row mapping, bound parameters, the lock and the statement count. */
describe('CartTypeOrmRepository', () => {
  describe('getOrCreateCart (the GET /cart read path)', () => {
    it('should insert-if-absent with DO NOTHING and then select, never writing an existing row', async () => {
      const at = new Date();
      const { repository, query } = build((sql) => (sql.startsWith('SELECT') ? [{ id: CART, updated_at: at }] : []));

      await expect(repository.getOrCreateCart(USER)).resolves.toEqual({ id: CART, updatedAt: at });

      expect(sqlOf(query, 0)).toContain('ON CONFLICT (user_id) DO NOTHING');
      expect(allSql(query).join(' ')).not.toContain('DO UPDATE');
      expect(sqlOf(query, 1)).toContain('SELECT id, updated_at FROM cart.cart WHERE user_id = $1');
      expect(query.mock.calls[0]?.[1]).toEqual([USER]);
    });

    it('should fail loudly when the row is missing after the insert', async () => {
      const { repository } = build([]);

      await expect(repository.getOrCreateCart(USER)).rejects.toThrow('cart row missing after insert');
    });
  });

  it('should map items by cart id and find an item only through the owner join', async () => {
    const { repository, query } = build([{ id: ITEM, offer_id: OFFER, quantity: 2 }]);

    await expect(repository.findItems(CART)).resolves.toEqual([{ id: ITEM, offerId: OFFER, quantity: 2 }]);
    await expect(repository.findItem(USER, ITEM)).resolves.toEqual({ id: ITEM, offerId: OFFER, quantity: 2 });
    expect(sqlOf(query, 1)).toContain('c.user_id = $2');
    expect(query.mock.calls[1]?.[1]).toEqual([ITEM, USER]);
  });

  it("should return null for an item that is not the buyer's", async () => {
    const { repository } = build([]);

    await expect(repository.findItem(USER, ITEM)).resolves.toBeNull();
  });

  describe('withUserLock', () => {
    it('should bound the lock wait, then take a per-buyer transaction advisory lock before any work', async () => {
      const { repository, query } = build([], { userMaxInflight: 3, lockTimeoutMs: 1500 });

      await repository.withUserLock(USER, async (tx) => {
        await tx.items();
      });

      expect(sqlOf(query, 0)).toBe('SET LOCAL lock_timeout = 1500');
      expect(sqlOf(query, 1)).toContain('pg_advisory_xact_lock');
      expect(query.mock.calls[1]?.[1]).toEqual([USER]);
      expect(sqlOf(query, 2)).toContain('c.user_id = $1');
    });

    it('should map a lock timeout (55P03) to a ServiceBusyError carrying Retry-After', async () => {
      const { repository } = build((sql) => {
        if (sql.includes('pg_advisory_xact_lock')) {
          throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
        }
        return [];
      });

      const error = await repository.withUserLock(USER, () => Promise.resolve()).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ServiceBusyError);
      expect((error as ServiceBusyError).retryAfterSeconds).toBe(1);
    });

    it('should also recognise the code on a wrapped driver error, and rethrow any other error unchanged', async () => {
      const wrapped = build(() => {
        throw Object.assign(new Error('x'), { driverError: { code: '55P03' } });
      });
      await expect(wrapped.repository.withUserLock(USER, () => Promise.resolve())).rejects.toBeInstanceOf(ServiceBusyError);

      const other = build([]);
      await expect(other.repository.withUserLock(USER, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    });

    it('should refuse with ServiceBusyError once the buyer has the maximum in flight, run nothing, and free the slot afterwards', async () => {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const { repository, query } = build([], { userMaxInflight: 2, lockTimeoutMs: 2000 });
      const first = repository.withUserLock(USER, () => gate);
      const second = repository.withUserLock(USER, () => gate);

      await expect(repository.withUserLock(USER, () => Promise.resolve())).rejects.toBeInstanceOf(ServiceBusyError);
      const callsWhileFull = query.mock.calls.length;
      await expect(repository.withUserLock('019b0000-0000-7000-8000-0000000000aa', () => Promise.resolve())).resolves.toBeUndefined();

      open();
      await Promise.all([first, second]);
      await expect(repository.withUserLock(USER, () => Promise.resolve('ok'))).resolves.toBe('ok');
      expect(callsWhileFull).toBeGreaterThan(0);
    });

    it('should free the slot when the work fails', async () => {
      const { repository } = build([], { userMaxInflight: 1, lockTimeoutMs: 2000 });

      await expect(repository.withUserLock(USER, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
      await expect(repository.withUserLock(USER, () => Promise.resolve('ok'))).resolves.toBe('ok');
    });
  });

  describe('writes', () => {
    const cartRows = (sql: string): unknown[] => (sql.includes('INSERT INTO cart.cart ') ? [{ id: CART }] : []);

    it('should add with an increment on conflict and create the cart row once per transaction', async () => {
      const { repository, query } = build(cartRows);

      await repository.withUserLock(USER, async (tx) => {
        await tx.addQuantity(OFFER, 2);
        await tx.addQuantity(OFFER, 3);
      });

      const sqls = allSql(query);
      expect(sqls.filter((s) => s.includes('INSERT INTO cart.cart ')).length).toBe(1);
      expect(sqls.find((s) => s.includes('INSERT INTO cart.cart_item'))).toContain('DO UPDATE SET quantity = cart_item.quantity + EXCLUDED.quantity');
      expect(query.mock.calls.at(-1)?.[1]).toEqual([CART, OFFER, 3]);
    });

    it('should write a whole merge in ONE statement through unnest, and do nothing for no writes', async () => {
      const { repository, query } = build(cartRows);

      await repository.withUserLock(USER, (tx) =>
        tx.setQuantities([
          { offerId: OFFER, quantity: 7 },
          { offerId: OFFER2, quantity: 1 },
        ]),
      );

      const merges = allSql(query).filter((s) => s.includes('unnest'));
      expect(merges).toHaveLength(1);
      expect(merges[0]).toContain('FROM unnest($2::uuid[], $3::int[])');
      expect(merges[0]).toContain('ON CONFLICT (cart_id, offer_id) DO UPDATE SET quantity = EXCLUDED.quantity');
      expect(query.mock.calls.at(-1)?.[1]).toEqual([CART, [OFFER, OFFER2], [7, 1]]);

      const empty = build(cartRows);
      await empty.repository.withUserLock(USER, (tx) => tx.setQuantities([]));
      expect(allSql(empty.query).some((s) => s.includes('cart.cart_item'))).toBe(false);
      expect(allSql(empty.query).some((s) => s.includes('INSERT INTO cart.cart '))).toBe(false);
    });

    it('should fail loudly when the cart upsert inside a transaction returns no row', async () => {
      const { repository } = build([]);

      await expect(repository.withUserLock(USER, (tx) => tx.addQuantity(OFFER, 1))).rejects.toThrow('cart upsert returned no row');
    });

    it('should update or delete an item in ONE statement through the owner join, bumping updated_at, and report whether a row matched', async () => {
      const hit = build([{ id: ITEM }]);
      const miss = build([]);

      await expect(hit.repository.withUserLock(USER, (tx) => tx.setQuantityById(ITEM, 4))).resolves.toBe(true);
      await expect(hit.repository.withUserLock(USER, (tx) => tx.deleteItem(ITEM))).resolves.toBe(true);
      await expect(miss.repository.withUserLock(USER, (tx) => tx.setQuantityById(ITEM, 4))).resolves.toBe(false);
      await expect(miss.repository.withUserLock(USER, (tx) => tx.deleteItem(ITEM))).resolves.toBe(false);

      // CTE-wrapped so the TypeORM driver returns plain rows (a bare DELETE ... RETURNING comes back as [rows, count]).
      expect(sqlOf(hit.query, 2)).toMatch(/^WITH u AS \(UPDATE/);
      expect(sqlOf(hit.query, 2)).toContain('c.user_id = $2');
      expect(sqlOf(hit.query, 2)).toContain('UPDATE cart.cart SET updated_at = now()');
      expect(hit.query.mock.calls[2]?.[1]).toEqual([ITEM, USER, 4]);
      const del = allSql(hit.query).find((s) => s.startsWith('WITH d AS (DELETE'))!;
      expect(del).toContain('c.user_id = $2');
      expect(del).toContain('UPDATE cart.cart SET updated_at = now()');
      // Per call: SET LOCAL, advisory lock, and the one statement. No separate touch round trip.
      expect(miss.query).toHaveBeenCalledTimes(6);
    });

    it('should clear every item and bump updated_at in ONE statement', async () => {
      const { repository, query } = build([]);

      await repository.withUserLock(USER, (tx) => tx.deleteAll());

      expect(query).toHaveBeenCalledTimes(3);
      expect(sqlOf(query, 2)).toContain('DELETE FROM cart.cart_item WHERE cart_id IN (SELECT id FROM c)');
      expect(sqlOf(query, 2)).toContain('UPDATE cart.cart SET updated_at = now()');
    });
  });
});
