import type { EventEnvelope } from '@lib/contracts';

import type { ProductIndexWriter } from '../product-index-writer';

/**
 * listing.flagged, moderation.listing.removed and listing.soft_deleted all do the same thing to the
 * index: the offer stops being indexable, so its entry goes and the rollups recompute. Moderation
 * case state is not projected, and none of the three deletes or creates a document.
 */
export function handleListingRemoval(
  event: EventEnvelope<{ product_id: string; offer_id: string }>,
  writer: ProductIndexWriter,
): Promise<void> {
  return writer.removeOffer(event.payload.product_id, event.payload.offer_id);
}
