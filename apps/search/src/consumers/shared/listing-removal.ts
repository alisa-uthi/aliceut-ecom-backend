import type { EventEnvelope } from '@lib/contracts';

import type { ProductIndexWriter } from '../../writer/product-index-writer';

/**
 * moderation.listing.removed and listing.soft_deleted are permanent: the offer's entry goes and the
 * rollups recompute. Moderation case state is not projected, and neither event deletes or creates a document.
 * Shared by the `listing-removed` and `listing-soft-deleted` consumers, which differ only in the topic they read.
 */
export function handleListingRemoval(
  event: EventEnvelope<{ product_id: string; offer_id: string }>,
  writer: ProductIndexWriter,
): Promise<void> {
  return writer.removeOffer(event.payload.product_id, event.payload.offer_id);
}
