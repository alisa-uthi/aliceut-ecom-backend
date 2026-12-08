import { fxRateUpdatedGroup } from '../consumers/fx-rate-updated/fx-rate-updated.group';
import { inventoryChangedGroup } from '../consumers/inventory-changed/inventory-changed.group';
import { listingFlaggedGroup } from '../consumers/listing-flagged/listing-flagged.group';
import { listingRemovedGroup } from '../consumers/listing-removed/listing-removed.group';
import { listingSoftDeletedGroup } from '../consumers/listing-soft-deleted/listing-soft-deleted.group';
import { offerChangedGroup } from '../consumers/offer-changed/offer-changed.group';
import { productChangedGroup } from '../consumers/product-changed/product-changed.group';
import { reservationExpiredGroup } from '../consumers/reservation-expired/reservation-expired.group';
import { sellerProfileChangedGroup } from '../consumers/seller-profile-changed/seller-profile-changed.group';
import { sellerReinstatedGroup } from '../consumers/seller-reinstated/seller-reinstated.group';
import { sellerSuspendedGroup } from '../consumers/seller-suspended/seller-suspended.group';
import type { SearchConsumerGroup } from '../consumers/shared/search-consumer';
import { suspensionExpiredGroup } from '../consumers/suspension-expired/suspension-expired.group';

/**
 * Every search consumer group, for tests only. Production does NOT read this list: each `consumers/<topic>/main.ts`
 * boots its own group, so a group missing here still runs. `search-consumer-groups.spec.ts` therefore also checks that the
 * list matches the consumer folders on disk and `docker/kafka/create-topics.sh`.
 */
export const SEARCH_CONSUMER_GROUPS: readonly SearchConsumerGroup[] = [
  productChangedGroup,
  offerChangedGroup,
  inventoryChangedGroup,
  reservationExpiredGroup,
  sellerSuspendedGroup,
  sellerReinstatedGroup,
  suspensionExpiredGroup,
  sellerProfileChangedGroup,
  listingFlaggedGroup,
  listingRemovedGroup,
  listingSoftDeletedGroup,
  fxRateUpdatedGroup,
];
