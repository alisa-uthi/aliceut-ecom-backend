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
import type { ProductIndexWriter } from './product-index-writer';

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

/** consumer-field-matrix.md section 3: twelve groups, each writing only the fields its own event owns. */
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
