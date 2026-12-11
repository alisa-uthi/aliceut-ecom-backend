import type { EventEnvelope, ModerationListingRemovedPayload, ProductIndexWriter } from '@lib/contracts';

import { defineSearchConsumer } from '../search-consumer';

/**
 * moderation.listing.removed is permanent: the offer's entry goes and the rollups recompute.
 * Moderation case state is not projected, and the event neither deletes nor creates a document.
 */
export function handleListingRemoved(event: EventEnvelope<ModerationListingRemovedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.removeOffer(event.payload.product_id, event.payload.offer_id);
}

/** search.listing-removed reads moderation.listing.removed. */
export const listingRemovedConsumer = defineSearchConsumer<ModerationListingRemovedPayload>('search.listing-removed', 'moderation.listing.removed', handleListingRemoved);
