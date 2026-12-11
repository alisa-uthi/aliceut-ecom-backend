import type { EventEnvelope, SellerProfileChangedPayload } from '@lib/contracts';
import type { ProductIndexWriter } from '@lib/contracts';

export function handleSellerProfileChanged(event: EventEnvelope<SellerProfileChangedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.renameSeller(event.payload.seller_id, event.payload.seller_name);
}
