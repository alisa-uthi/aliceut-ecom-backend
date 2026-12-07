import type {
  EventEnvelope,
  FxRateUpdatedPayload,
  InventoryChangedPayload,
  InventoryReservationExpiredPayload,
  ListingFlaggedPayload,
  ListingSoftDeletedPayload,
  ModerationListingRemovedPayload,
  OfferChangedPayload,
  ProductChangedPayload,
  SellerProfileChangedPayload,
  SellerReinstatedPayload,
  SellerSuspendedPayload,
  SellerSuspensionExpiredPayload,
} from '@lib/contracts';

import { handleFxRateUpdated } from './handlers/fx-rate-updated';
import { handleInventoryChanged, handleReservationExpired } from './handlers/inventory';
import { handleListingFlagged, handleListingRemoval } from './handlers/listing-removal';
import { handleOfferChanged } from './handlers/offer-changed';
import { handleProductChanged } from './handlers/product-changed';
import { handleSellerProfileChanged, handleSellerReinstated, handleSellerSuspended, handleSuspensionExpired } from './handlers/seller';
import type { ProductIndexWriter } from './writer/product-index-writer';

/** One Kafka consumer group: what it reads and what it does to the index. Pure: no Kafka, no Nest. */
export interface SearchConsumerGroup {
  readonly group: string;
  readonly topic: string;
  handle(event: EventEnvelope, writer: ProductIndexWriter): Promise<void>;
}

/** The decoded Avro payload is already shaped by the topic's schema, so the cast is the schema's guarantee. */
function define<P>(
  group: string,
  topic: string,
  handler: (event: EventEnvelope<P>, writer: ProductIndexWriter) => Promise<void>,
): SearchConsumerGroup {
  return { group, topic, handle: (event, writer) => handler(event as EventEnvelope<P>, writer) };
}

/**
 * consumer-field-matrix.md section 3: one group per event, each writing only the fields its own event owns.
 * This list is the only place a group is registered; `apps/workers` hosts whatever it holds (retry, dedupe, DLQ come with it).
 *
 * Adding a group:
 * 1. Event with a schema already in `libs/contracts`, and a handler that can reuse an existing `ProductIndexWriter` method:
 *    write the handler in `handlers/` + its spec, add one `define()` line below, add the row to `EXPECTED` in
 *    `search-consumer-groups.spec.ts`, add the group and its topic to `docker/kafka/create-topics.sh`, and add the row to
 *    consumer-field-matrix.md section 3.
 * 2. New event: first add `libs/contracts/avro/<topic>.avsc` and regenerate `event-payloads.generated.ts`, then do step 1.
 * 3. New kind of index write: also add the method to `ProductIndexWriter`, implement it in `http-product-index-writer.ts`
 *    (`painless.ts` for scripted updates), and record it in `fake-writer.testing.ts`. Guard any field that has several
 *    writers with the event's `occurredAt` (ADR 0036).
 * A handler throws `SearchIndexingError` with `retryable` set deliberately: true retries in place, false dead-letters.
 */
export const SEARCH_CONSUMER_GROUPS: readonly SearchConsumerGroup[] = [
  define<ProductChangedPayload>('search.product-changed', 'product.changed', handleProductChanged),
  define<OfferChangedPayload>('search.offer-changed', 'offer.changed', (event, writer) => handleOfferChanged(event, writer)),
  define<InventoryChangedPayload>('search.inventory-changed', 'inventory.changed', handleInventoryChanged),
  define<InventoryReservationExpiredPayload>('search.reservation-expired', 'inventory.reservation_expired', handleReservationExpired),
  define<SellerSuspendedPayload>('search.seller-suspended', 'seller.suspended', handleSellerSuspended),
  define<SellerReinstatedPayload>('search.seller-reinstated', 'seller.reinstated', handleSellerReinstated),
  define<SellerSuspensionExpiredPayload>('search.suspension-expired', 'seller.suspension_expired', handleSuspensionExpired),
  define<SellerProfileChangedPayload>('search.seller-profile-changed', 'seller.profile_changed', handleSellerProfileChanged),
  define<ListingFlaggedPayload>('search.listing-flagged', 'listing.flagged', handleListingFlagged),
  define<ModerationListingRemovedPayload>('search.listing-removed', 'moderation.listing.removed', handleListingRemoval),
  define<ListingSoftDeletedPayload>('search.listing-soft-deleted', 'listing.soft_deleted', handleListingRemoval),
  define<FxRateUpdatedPayload>('search.fx-rate-updated', 'fx_rate.updated', handleFxRateUpdated),
];
