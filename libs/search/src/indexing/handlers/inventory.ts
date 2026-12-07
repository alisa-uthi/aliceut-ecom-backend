import type { EventEnvelope, InventoryChangedPayload, InventoryReservationExpiredPayload } from '@lib/contracts';

import type { ProductIndexWriter } from '../writer/product-index-writer';
import { SearchIndexingError } from '../writer/search-indexing.error';

/**
 * inventory.changed is not synonymous with an availability change: a SHIPMENT moves on_hand and
 * reserved by the same quantity, so available does not move and nothing indexed depends on it.
 */
export async function handleInventoryChanged(event: EventEnvelope<InventoryChangedPayload>, writer: ProductIndexWriter): Promise<void> {
  const p = event.payload;
  if (p.change_reason === 'SHIPMENT') {
    return;
  }
  if (p.change_reason === 'UNKNOWN') {
    throw new SearchIndexingError(`inventory.changed ${event.event_id} carries change_reason UNKNOWN, which has no defined effect`, false);
  }
  await writer.setAvailability(p.product_id, p.offer_id, p.available_qty, event.occurred_at);
}

export async function handleReservationExpired(
  event: EventEnvelope<InventoryReservationExpiredPayload>,
  writer: ProductIndexWriter,
): Promise<void> {
  const p = event.payload;
  await writer.setAvailability(p.product_id, p.offer_id, p.available_qty, event.occurred_at);
}
