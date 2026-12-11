import type { EventEnvelope, SellerSuspensionExpiredPayload } from '@lib/contracts';
import type { ProductIndexWriter } from '@lib/contracts';

export function handleSuspensionExpired(event: EventEnvelope<SellerSuspensionExpiredPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, true, event.occurred_at);
}
