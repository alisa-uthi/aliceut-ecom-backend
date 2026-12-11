import type { EventEnvelope, SellerSuspendedPayload } from '@lib/contracts';
import type { ProductIndexWriter } from '@lib/contracts';

export function handleSellerSuspended(event: EventEnvelope<SellerSuspendedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, false, event.occurred_at);
}
