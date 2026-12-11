/**
 * DEV ONLY. Never import this from a test fixture or any app code.
 *
 * Writes the curated seed straight into Postgres in ONE transaction. This is a deliberate exception
 * to "no cross-schema writes": identity, seller, catalog, pricing and inventory have no running apps
 * yet, and a dev tool under tools/ is the only place allowed to touch all five schemas at once.
 *
 * Idempotent: every primary key is a deterministic UUIDv5 and every insert is ON CONFLICT DO NOTHING,
 * so a second run inserts nothing. Outbox rows are appended (through OutboxService, in the same
 * transaction) only for rows this run actually inserted, so reruns add no events either.
 */
import type { DataSource, EntityManager } from 'typeorm';


import { inventoryChangedEvent, offerChangedEvent, productChangedEvent, sellerProfileChangedEvent } from './events';
import { type AccountsFixture, type Fixture, type FixtureSeller } from './fixture';
import { assertAdminAllowed, type SeedTarget } from './guard';
import { buildPlan, sellerProfileId, userIdForEmail } from './plan';
import { OutboxService } from '../../../libs/platform';

/** auth-jwt-design.md 7: argon2id, 64 MiB, time cost 3, parallelism 4. */
export const ARGON2_PARAMS = { memoryCost: 65536, timeCost: 3, parallelism: 4 } as const;

/** argon2 is a native module: load it only when something is really hashed, so unit tests that import this file never do. */
async function argon2idHash(password: string): Promise<string> {
  const argon2 = await import('argon2');
  return argon2.hash(password, { type: argon2.argon2id, ...ARGON2_PARAMS });
}

export interface SeedCounts {
  categories: number;
  products: number;
  variants: number;
  images: number;
  offers: number;
  pricingRows: number;
  stock: number;
  users: number;
  sellerProfiles: number;
  outboxEvents: number;
}

export interface SeedOptions {
  withEvents: boolean;
  /** Test seam: replaces argon2 so unit-level runs stay fast. Production use always hashes for real. */
  hashPassword?: (password: string) => Promise<string>;
  /** Where the seed is writing. Omitted means a local target (unit-level callers); main.ts always passes the real one. */
  target?: SeedTarget;
  env?: Readonly<Record<string, string | undefined>>;
  /** Receives one line per skipped existing user. */
  log?: (line: string) => void;
}

type Row = Record<string, unknown>;

async function insertCount(manager: EntityManager, sql: string, params: unknown[]): Promise<number> {
  const result: unknown = await manager.query(`${sql} RETURNING 1 AS inserted`, params);
  // TypeORM returns the bare rows for an INSERT ... RETURNING on pg; tolerate the [rows, count] shape too.
  if (Array.isArray(result) && Array.isArray(result[0])) {
    return (result[0] as unknown[]).length;
  }
  return Array.isArray(result) ? result.length : 0;
}

async function selectRows(manager: EntityManager, sql: string, params: unknown[] = []): Promise<Row[]> {
  return manager.query<Row[]>(sql, params);
}

const emptyCounts = (): SeedCounts => ({
  categories: 0, products: 0, variants: 0, images: 0, offers: 0, pricingRows: 0, stock: 0, users: 0, sellerProfiles: 0, outboxEvents: 0,
});

export async function runSeed(dataSource: DataSource, fixture: Fixture, accounts: AccountsFixture, options: SeedOptions): Promise<SeedCounts> {
  const hashPassword =
    options.hashPassword ?? argon2idHash;
  const log = options.log ?? ((): void => undefined);
  assertAdminAllowed(accounts.accounts.map((a) => a.roles), options.target ?? { host: 'localhost', local: true }, options.env ?? {});
  const plan = buildPlan(fixture, accounts);
  const counts = emptyCounts();
  const outbox = new OutboxService();
  const nowIso = new Date().toISOString();

  // Outside the transaction: an argon2id hash takes ~100 ms and 64 MiB, which must not hold a transaction open.
  const emails = accounts.accounts.map((a) => a.email.toLowerCase());
  const existingIds = new Map<string, string>(
    (await dataSource.query<Row[]>('SELECT id, LOWER(email) AS email FROM identity."user" WHERE LOWER(email) = ANY($1::text[])', [emails])).map((r) => [String(r['email']), String(r['id'])]),
  );
  for (const account of accounts.accounts) {
    const found = existingIds.get(account.email.toLowerCase());
    if (found !== undefined && found !== userIdForEmail(account.email)) {
      throw new Error(`Aborting: user ${account.email} already exists with a different id (${found}). The seed will not attach a seller profile or offers to an account it did not create; remove that user or use a fresh database.`);
    }
  }
  const hashes = new Map<string, string>();
  for (const account of accounts.accounts) {
    if (account.password !== null && !existingIds.has(account.email.toLowerCase())) {
      hashes.set(account.email.toLowerCase(), await hashPassword(account.password));
    }
  }

  await dataSource.transaction(async (manager) => {
    const append = async (event: ReturnType<typeof productChangedEvent>): Promise<void> => {
      if (options.withEvents) {
        await outbox.append(event, manager);
        counts.outboxEvents += 1;
      }
    };

    // identity.user. A pre-checked map decides what to insert; ON CONFLICT DO NOTHING stays the race guard.
    for (const account of accounts.accounts) {
      if (existingIds.has(account.email.toLowerCase())) {
        log(`skipped existing user ${account.email}`);
        continue;
      }
      const passwordHash = hashes.get(account.email.toLowerCase()) ?? null;
      counts.users += await insertCount(
        manager,
        `INSERT INTO identity."user"
           (id, email, full_name, roles, email_verified, account_type, password_hash, status, preferred_currency, business_name, created_at, updated_at)
         VALUES ($1, $2, $3, $4::text[], $5, $6, $7, 'ACTIVE', $8, $9, now(), now())
         ON CONFLICT DO NOTHING`,
        [userIdForEmail(account.email), account.email, account.full_name, account.roles, account.password !== null, account.account_type, passwordHash, account.preferred_currency, account.business_name],
      );
    }
    const userIds = new Map<string, string>(
      (await selectRows(manager, 'SELECT id, LOWER(email) AS email FROM identity."user" WHERE LOWER(email) = ANY($1::text[])', [accounts.accounts.map((a) => a.email.toLowerCase())])).map((r) => [String(r['email']), String(r['id'])]),
    );

    // seller.seller_profile: APPROVED + ACTIVE set directly, bypassing the KYC queue (US-P-06).
    const sellers = new Map<string, { profileId: string; fixture: FixtureSeller }>();
    for (const seller of accounts.sellers) {
      const userId = userIds.get(seller.email.toLowerCase());
      if (userId === undefined) throw new Error(`Seeded seller ${seller.key} has no user row.`);
      const inserted = await insertCount(
        manager,
        `INSERT INTO seller.seller_profile
           (id, user_id, business_name, tax_id, address_line_1, city, state_region, postal_code, country_code,
            kyc_status, suspension_status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'APPROVED', 'ACTIVE', now(), now())
         ON CONFLICT DO NOTHING`,
        [sellerProfileId(seller.key), userId, seller.business_name, seller.tax_id, seller.address_line_1, seller.city, seller.state_region, seller.postal_code, seller.country_code],
      );
      counts.sellerProfiles += inserted;
      const rows = await selectRows(manager, 'SELECT id FROM seller.seller_profile WHERE user_id = $1', [userId]);
      const profileId = String(rows[0]?.['id']);
      sellers.set(seller.key, { profileId, fixture: seller });
      if (inserted > 0) await append(sellerProfileChangedEvent(profileId, seller, nowIso));
    }

    // catalog.category: parents first (plan order). The (parent, slug) unique index wins over our id, so resolve ids by path afterwards.
    const categoryIds = new Map<string, string>();
    for (const category of plan.categories) {
      counts.categories += await insertCount(
        manager,
        `INSERT INTO catalog.category (id, parent_id, name, slug, is_prohibited, created_at, updated_at)
         VALUES ($1, $2, $3, $4, false, now(), now())
         ON CONFLICT DO NOTHING`,
        [category.id, category.parentId === null ? null : (categoryIds.get(category.parentId) ?? category.parentId), category.name, category.slug],
      );
      const found = await selectRows(
        manager,
        'SELECT id FROM catalog.category WHERE slug = $1 AND parent_id IS NOT DISTINCT FROM $2::uuid',
        [category.slug, category.parentId === null ? null : (categoryIds.get(category.parentId) ?? category.parentId)],
      );
      categoryIds.set(category.id, String(found[0]?.['id']));
    }

    const productsByRef = new Map(plan.products.map((p) => [p.sourceReference, p]));
    const insertedProducts = new Set<string>();
    for (const product of plan.products) {
      const seller = sellers.get(product.sellerKey);
      if (seller === undefined) throw new Error(`Unknown seller ${product.sellerKey}.`);
      const categoryId = categoryIds.get(product.categoryId) ?? product.categoryId;
      const inserted = await insertCount(
        manager,
        `INSERT INTO catalog.product
           (id, category_id, created_by_seller_id, title, description, brand, status, source_reference, attributes, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7, NULL, $8, $8)
         ON CONFLICT DO NOTHING`,
        [product.id, categoryId, seller.profileId, product.title, product.description, product.brand, product.sourceReference, nowIso],
      );
      counts.products += inserted;
      if (inserted > 0) insertedProducts.add(product.id);
      for (const variant of product.variants) {
        counts.variants += await insertCount(
          manager,
          `INSERT INTO catalog.product_variant (id, product_id, sku, attributes, created_at, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, now(), now())
           ON CONFLICT DO NOTHING`,
          [variant.id, product.id, variant.sku, JSON.stringify(variant.attributes)],
        );
      }
      for (const image of product.images) {
        counts.images += await insertCount(
          manager,
          `INSERT INTO catalog.product_image (id, product_id, storage_key, alt_text, position, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, now(), now())
           ON CONFLICT DO NOTHING`,
          [image.id, product.id, image.storageKey, image.altText, image.position],
        );
      }
      // The product event goes out before any of its offers (same transaction, appended in order).
      if (inserted > 0) {
        await append({ ...productChangedEvent({ ...product, categoryId }, nowIso) });
      }
    }

    for (const offer of plan.offers) {
      const product = productsByRef.get(offer.productRef);
      const seller = sellers.get(offer.sellerKey);
      if (product === undefined || seller === undefined) throw new Error(`Offer ${offer.key} references an unknown product or seller.`);
      const offerInserted = await insertCount(
        manager,
        `INSERT INTO catalog.offer
           (id, seller_profile_id, product_id, variant_id, native_currency_code, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', now(), now())
         ON CONFLICT DO NOTHING`,
        [offer.id, seller.profileId, product.id, offer.variantId, offer.currency],
      );
      counts.offers += offerInserted;
      for (const price of offer.prices) {
        counts.pricingRows += await insertCount(
          manager,
          `INSERT INTO pricing.offer_price (id, offer_id, amount, price_type, min_qty, starts_at, ends_at, created_at, updated_at)
           VALUES ($1, $2, $3::numeric, $4, 1, $5, $6, now(), now())
           ON CONFLICT DO NOTHING`,
          [price.id, offer.id, price.amount, price.priceType, price.startsAt, price.endsAt],
        );
      }
      const stockInserted = await insertCount(
        manager,
        `INSERT INTO inventory.stock (offer_id, product_id, on_hand_qty, reserved_qty, created_at, updated_at)
         VALUES ($1, $2, $3, 0, now(), now())
         ON CONFLICT DO NOTHING`,
        [offer.id, product.id, offer.onHandQty],
      );
      counts.stock += stockInserted;
      if (offerInserted > 0) await append(offerChangedEvent(offer, product.id, seller.profileId, seller.fixture));
      if (stockInserted > 0) await append(inventoryChangedEvent(offer, product.id, seller.profileId));
    }
  });
  return counts;
}
