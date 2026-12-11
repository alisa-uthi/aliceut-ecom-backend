import type { EventEnvelope, InventoryReservationExpiredPayload } from '@lib/contracts';
import type { ProductIndexWriter } from '@lib/contracts';

import { defineSearchConsumer } from '../search-consumer';

export async function handleReservationExpired(
  event: EventEnvelope<InventoryReservationExpiredPayload>,
  writer: ProductIndexWriter,
): Promise<void> {
  const p = event.payload;
  await writer.setAvailability(p.product_id, p.offer_id, p.available_qty, event.occurred_at);
}

/** search.reservation-expired reads inventory.reservation_expired. */
export const reservationExpiredConsumer = defineSearchConsumer<InventoryReservationExpiredPayload>('search.reservation-expired', 'inventory.reservation_expired', handleReservationExpired);
