import { fxRateUpdatedConsumer } from './fx-rate-updated/fx-rate-updated.consumer';
import { inventoryChangedConsumer } from './inventory-changed/inventory-changed.consumer';
import { listingFlaggedConsumer } from './listing-flagged/listing-flagged.consumer';
import { listingRemovedConsumer } from './listing-removed/listing-removed.consumer';
import { listingSoftDeletedConsumer } from './listing-soft-deleted/listing-soft-deleted.consumer';
import { offerChangedConsumer } from './offer-changed/offer-changed.consumer';
import { productChangedConsumer } from './product-changed/product-changed.consumer';
import { reservationExpiredConsumer } from './reservation-expired/reservation-expired.consumer';
import type { SearchConsumerGroup } from './search-consumer';
import { sellerProfileChangedConsumer } from './seller-profile-changed/seller-profile-changed.consumer';
import { sellerReinstatedConsumer } from './seller-reinstated/seller-reinstated.consumer';
import { sellerSuspendedConsumer } from './seller-suspended/seller-suspended.consumer';
import { suspensionExpiredConsumer } from './suspension-expired/suspension-expired.consumer';

/**
 * Every search consumer group. The single `search-consumer` image boots exactly one of them, chosen by the
 * `CONSUMER_GROUP` env var (`search.product-changed`), so a group missing here cannot run.
 */
export const SEARCH_CONSUMERS: readonly SearchConsumerGroup[] = [
  productChangedConsumer,
  offerChangedConsumer,
  inventoryChangedConsumer,
  reservationExpiredConsumer,
  sellerSuspendedConsumer,
  sellerReinstatedConsumer,
  suspensionExpiredConsumer,
  sellerProfileChangedConsumer,
  listingFlaggedConsumer,
  listingRemovedConsumer,
  listingSoftDeletedConsumer,
  fxRateUpdatedConsumer,
];

/** Looks a consumer up by its group (`search.offer-changed`). Throws, listing the valid names, so a typo fails at start. */
export function findSearchConsumer(name: string | undefined): SearchConsumerGroup {
  const found = SEARCH_CONSUMERS.find((consumer) => consumer.group === name);
  if (found === undefined) {
    const valid = SEARCH_CONSUMERS.map((consumer) => consumer.group).join(', ');
    throw new Error(`Unknown CONSUMER_GROUP "${name ?? ''}". Set it to one of: ${valid}`);
  }
  return found;
}
