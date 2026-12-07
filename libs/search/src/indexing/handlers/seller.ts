import type {
  EventEnvelope,
  SellerProfileChangedPayload,
  SellerReinstatedPayload,
  SellerSuspendedPayload,
  SellerSuspensionExpiredPayload,
} from '@lib/contracts';

import type { ProductIndexWriter } from '../writer/product-index-writer';

export function handleSellerSuspended(event: EventEnvelope<SellerSuspendedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, false, event.occurred_at);
}

export function handleSellerReinstated(event: EventEnvelope<SellerReinstatedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, true, event.occurred_at);
}

export function handleSuspensionExpired(event: EventEnvelope<SellerSuspensionExpiredPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, true, event.occurred_at);
}

export function handleSellerProfileChanged(event: EventEnvelope<SellerProfileChangedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.renameSeller(event.payload.seller_id, event.payload.seller_name);
}
