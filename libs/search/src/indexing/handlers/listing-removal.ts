import type { EventEnvelope, ListingFlaggedPayload } from '@lib/contracts';

import type { ProductIndexWriter } from '../writer/product-index-writer';

/**
 * moderation.listing.removed and listing.soft_deleted are permanent: the offer's entry goes and the
 * rollups recompute. Moderation case state is not projected, and neither event deletes or creates a document.
 */
export function handleListingRemoval(
  event: EventEnvelope<{ product_id: string; offer_id: string }>,
  writer: ProductIndexWriter,
): Promise<void> {
  return writer.removeOffer(event.payload.product_id, event.payload.offer_id);
}

/** listing.flagged is not permanent: the entry stays with status FLAGGED, out of every rollup, and keeps its stock. */
export function handleListingFlagged(event: EventEnvelope<ListingFlaggedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setOfferStatus(event.payload.product_id, event.payload.offer_id, 'FLAGGED', event.occurred_at);
}
