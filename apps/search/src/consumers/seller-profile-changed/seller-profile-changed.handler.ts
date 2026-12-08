import type { EventEnvelope, SellerProfileChangedPayload } from '@lib/contracts';

import type { ProductIndexWriter } from '../../writer/product-index-writer';

export function handleSellerProfileChanged(event: EventEnvelope<SellerProfileChangedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.renameSeller(event.payload.seller_id, event.payload.seller_name);
}
