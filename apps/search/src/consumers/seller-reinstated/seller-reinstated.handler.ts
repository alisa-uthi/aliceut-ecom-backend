import type { EventEnvelope, SellerReinstatedPayload } from '@lib/contracts';

import type { ProductIndexWriter } from '../../writer/product-index-writer';

export function handleSellerReinstated(event: EventEnvelope<SellerReinstatedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, true, event.occurred_at);
}
