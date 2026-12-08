import type { EventEnvelope, ListingFlaggedPayload } from '@lib/contracts';

import type { ProductIndexWriter } from '../../writer/product-index-writer';

/** listing.flagged is not permanent: the entry stays with status FLAGGED, out of every rollup, and keeps its stock. */
export function handleListingFlagged(event: EventEnvelope<ListingFlaggedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setOfferStatus(event.payload.product_id, event.payload.offer_id, 'FLAGGED', event.occurred_at);
}
