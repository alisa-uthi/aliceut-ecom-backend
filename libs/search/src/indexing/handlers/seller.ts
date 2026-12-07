import type {
  EventEnvelope,
  SellerProfileChangedPayload,
  SellerReinstatedPayload,
  SellerSuspendedPayload,
  SellerSuspensionExpiredPayload,
} from '@lib/contracts';

import type { ProductIndexWriter } from '../product-index-writer';

export function handleSellerSuspended(event: EventEnvelope<SellerSuspendedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, false);
}

export function handleSellerReinstated(event: EventEnvelope<SellerReinstatedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, true);
}

export function handleSuspensionExpired(event: EventEnvelope<SellerSuspensionExpiredPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, true);
}

export function handleSellerProfileChanged(event: EventEnvelope<SellerProfileChangedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.renameSeller(event.payload.seller_id, event.payload.seller_name);
}
