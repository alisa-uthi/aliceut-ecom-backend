/**
 * `npm run search:seed-events` - inserts fixture events into `platform.outbox_event` so the search
 * consumers can be exercised by hand against the local compose stack (docs/local-search-indexing.md).
 *
 *   npm run search:seed-events -- --scenario <name>
 *   npm run search:seed-events -- --replay
 *
 * Operator tooling, not application code. It writes through `OutboxService` (platform owns the outbox
 * table), in one transaction per scenario, and reads DATABASE_URL straight from the environment like
 * tools/outbox/redrive.ts. The relay running in `outbox-relay` then publishes the rows to Kafka.
 *
 * `--replay` sets every seeded row that was already published back to PENDING. The relay then
 * publishes the SAME event ids again, so the consumers must answer DUPLICATE and change nothing
 * (consumer idempotency). It is the one direct UPDATE here; it is dev-only and scoped to the seed
 * correlation id.
 */
import { DataSource } from 'typeorm';

import type {
  FxRateUpdatedPayload,
  InventoryChangedPayload,
  ListingSoftDeletedPayload,
  OfferChangedPayload,
  ProductChangedPayload,
  SellerProfileChangedPayload,
  SellerReinstatedPayload,
  SellerSuspendedPayload,
} from '../../libs/contracts';
import { OutboxService, type DomainEvent } from '../../libs/platform';

export const SEED_CORRELATION_ID = '0192b3c4-0000-7000-8000-5eed00000001';

const PRODUCT = '0192b3c4-0000-7000-8000-000000000001';
const CATEGORY = '0192b3c4-0000-7000-8000-000000000002';
const VARIANT = '0192b3c4-0000-7000-8000-000000000003';
const OFFER_A = '0192b3c4-0000-7000-8000-000000000011';
const OFFER_B = '0192b3c4-0000-7000-8000-000000000012';
const SELLER_A = '0192b3c4-0000-7000-8000-000000000021';
const SELLER_B = '0192b3c4-0000-7000-8000-000000000022';
const USER = '0192b3c4-0000-7000-8000-000000000031';
const FX_AGGREGATE = '0192b3c4-0000-7000-8000-0000000000f0';

const at = (): string => new Date().toISOString();

function event(aggregateType: string, aggregateId: string, topic: string, payload: unknown): DomainEvent {
  return { aggregateType, aggregateId, topic, eventType: topic, eventVersion: 1, payload, correlationId: SEED_CORRELATION_ID };
}

const productCreated = (): ProductChangedPayload => ({
  product_id: PRODUCT,
  change_type: 'CREATED',
  category_id: CATEGORY,
  category_path: ['electronics', 'audio'],
  title: 'Seed Headphones',
  brand: 'SeedBrand',
  description: 'Seeded by npm run search:seed-events',
  status: 'ACTIVE',
  created_at: at(),
  variants: [{ variant_id: VARIANT, sku: 'SEED-1', attributes: JSON.stringify({ color: 'black' }) }],
  images: [{ storage_key: 'products/seed/1.jpg', position: 0 }],
});

const offer = (offerId: string, sellerId: string, sellerName: string, usd: string, status = 'ACTIVE'): OfferChangedPayload => ({
  offer_id: offerId,
  product_id: PRODUCT,
  seller_id: sellerId,
  variant_id: VARIANT,
  change_type: 'CREATED',
  status,
  seller_name: sellerName,
  seller_active: true,
  currency_code: 'USD',
  prices: [{ amount: usd, price_type: 'LIST', starts_at: null, ends_at: null }],
  display_prices: { USD: usd },
});

const inventory = (offerId: string, sellerId: string, qty: number): InventoryChangedPayload => ({
  offer_id: offerId,
  product_id: PRODUCT,
  seller_id: sellerId,
  on_hand_qty: qty,
  reserved_qty: 0,
  available_qty: qty,
  change_reason: 'MANUAL_UPDATE',
  delta: qty,
  adjustment_reason: null,
});

const suspended = (): SellerSuspendedPayload => ({
  seller_id: SELLER_B,
  seller_user_id: USER,
  reason: 'Seeded suspension',
  admin_user_id: USER,
  suspended_at: at(),
  offer_ids: [OFFER_B],
  is_permanent: true,
  suspended_until: null,
  duration_label: 'Permanent',
  seller_name: 'Seed Seller B',
  seller_email: 'seller-b@example.com',
  business_name: 'Seed Seller B Ltd',
});

const reinstated = (): SellerReinstatedPayload => ({
  seller_id: SELLER_B,
  seller_user_id: USER,
  seller_email: 'seller-b@example.com',
  seller_name: 'Seed Seller B',
  business_name: 'Seed Seller B Ltd',
  admin_id: USER,
  reinstated_at: at(),
  reason: null,
  offer_ids: [OFFER_B],
});

const renamed = (): SellerProfileChangedPayload => ({ seller_id: SELLER_A, seller_name: 'Seed Seller A (renamed)', changed_at: at() });
const softDeleted = (): ListingSoftDeletedPayload => ({ product_id: PRODUCT, offer_id: OFFER_A, seller_id: SELLER_A, deleted_at: at() });
const fx = (): FxRateUpdatedPayload => ({
  base_currency: 'USD',
  rates: [
    { currency_code: 'THB', rate: '36.50000000', as_of: at() },
    { currency_code: 'JPY', rate: '150.00000000', as_of: at() },
    { currency_code: 'SGD', rate: '1.35000000', as_of: at() },
  ],
});

/** A schema-valid offer.changed with no LIST row: the relay publishes it, the consumer cannot index it, so it is dead-lettered. */
const poisonOffer = (): OfferChangedPayload => ({
  ...offer(OFFER_A, SELLER_A, 'Seed Seller A', '1.0000'),
  prices: [{ amount: '1.0000', price_type: 'SALE', starts_at: null, ends_at: null }],
});

/** Event names ordered as the walkthrough runs them. Everything is keyed on the product (or seller) it belongs to. */
export const SCENARIOS: Record<string, () => DomainEvent[]> = {
  basic: () => [
    event('product', PRODUCT, 'product.changed', productCreated()),
    event('offer', PRODUCT, 'offer.changed', offer(OFFER_A, SELLER_A, 'Seed Seller A', '20.0000')),
    event('offer', PRODUCT, 'offer.changed', offer(OFFER_B, SELLER_B, 'Seed Seller B', '15.0000')),
    event('inventory', PRODUCT, 'inventory.changed', inventory(OFFER_A, SELLER_A, 10)),
    event('inventory', PRODUCT, 'inventory.changed', inventory(OFFER_B, SELLER_B, 3)),
  ],
  suspend: () => [event('seller', SELLER_B, 'seller.suspended', suspended())],
  reinstate: () => [event('seller', SELLER_B, 'seller.reinstated', reinstated())],
  // offer.changed for A with status INACTIVE: the entry stays (with its stock), the rollups drop it
  deactivate: () => [event('offer', PRODUCT, 'offer.changed', offer(OFFER_A, SELLER_A, 'Seed Seller A', '20.0000', 'INACTIVE'))],
  // seeded in a separate invocation so the outbox stamps a LATER occurred_at than deactivate
  reactivate: () => [event('offer', PRODUCT, 'offer.changed', offer(OFFER_A, SELLER_A, 'Seed Seller A', '20.0000'))],
  rename: () => [event('seller', SELLER_A, 'seller.profile_changed', renamed())],
  'remove-offer': () => [event('offer', PRODUCT, 'listing.soft_deleted', softDeleted())],
  'remove-product': () => [event('product', PRODUCT, 'product.changed', { ...productCreated(), change_type: 'REMOVED' })],
  fx: () => [event('fx_rate', FX_AGGREGATE, 'fx_rate.updated', fx())],
  poison: () => [event('offer', PRODUCT, 'offer.changed', poisonOffer())],
};

export class SeedUsageError extends Error {}

const USAGE = `Usage: npm run search:seed-events -- (--scenario <${Object.keys(SCENARIOS).join('|')}> | --replay)`;

export function parseSeedArgs(argv: readonly string[]): { scenario?: string; replay: boolean } {
  if (argv.length === 1 && argv[0] === '--replay') {
    return { replay: true };
  }
  if (argv.length === 2 && argv[0] === '--scenario') {
    const scenario = argv[1] ?? '';
    if (!(scenario in SCENARIOS)) {
      throw new SeedUsageError(`Unknown scenario "${scenario}". ${USAGE}`);
    }
    return { scenario, replay: false };
  }
  throw new SeedUsageError(USAGE);
}

async function main(argv: readonly string[]): Promise<string> {
  const args = parseSeedArgs(argv);
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    throw new SeedUsageError('DATABASE_URL is required, e.g. postgresql://aliceut_app:<password>@localhost:5432/aliceut');
  }
  const dataSource = await new DataSource({ type: 'postgres', url, synchronize: false, entities: [] }).initialize();
  try {
    if (args.replay) {
      const rows: unknown = await dataSource.query(
        `UPDATE platform.outbox_event
            SET publication_status = 'PENDING', attempt_count = 0, published_at = NULL, updated_at = now()
          WHERE correlation_id = $1 AND publication_status = 'PUBLISHED'
      RETURNING id`,
        [SEED_CORRELATION_ID],
      );
      const count = Array.isArray(rows) ? (Array.isArray(rows[0]) ? (rows[0] as unknown[]).length : rows.length) : 0;
      return `Reset ${count} published seed event(s) to PENDING; the relay will publish the same event ids again.`;
    }
    const events = SCENARIOS[args.scenario ?? '']?.() ?? [];
    const outbox = new OutboxService();
    await dataSource.transaction(async (manager) => {
      for (const seeded of events) {
        await outbox.append(seeded, manager);
      }
    });
    return `Seeded ${events.length} event(s) for scenario "${args.scenario}": ${events.map((e) => e.topic).join(', ')}`;
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (message) => process.stdout.write(`${message}
`),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}
`);
      process.exitCode = error instanceof SeedUsageError ? 2 : 1;
    },
  );
}
