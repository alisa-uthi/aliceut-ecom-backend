import type { EventEnvelope, ListingSoftDeletedPayload, ProductIndexWriter } from '@lib/contracts';

import { defineSearchConsumer } from '../search-consumer';

/**
 * listing.soft_deleted is permanent for the index: the offer's entry goes and the rollups recompute.
 * The event neither deletes nor creates a document.
 */
export function handleListingSoftDeleted(event: EventEnvelope<ListingSoftDeletedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.removeOffer(event.payload.product_id, event.payload.offer_id);
}

/** search.listing-soft-deleted reads listing.soft_deleted. */
export const listingSoftDeletedConsumer = defineSearchConsumer<ListingSoftDeletedPayload>('search.listing-soft-deleted', 'listing.soft_deleted', handleListingSoftDeleted);
