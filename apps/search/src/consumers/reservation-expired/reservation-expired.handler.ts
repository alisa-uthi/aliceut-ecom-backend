import type { EventEnvelope, InventoryReservationExpiredPayload } from '@lib/contracts';

import type { ProductIndexWriter } from '../../writer/product-index-writer';

export async function handleReservationExpired(
  event: EventEnvelope<InventoryReservationExpiredPayload>,
  writer: ProductIndexWriter,
): Promise<void> {
  const p = event.payload;
  await writer.setAvailability(p.product_id, p.offer_id, p.available_qty, event.occurred_at);
}
