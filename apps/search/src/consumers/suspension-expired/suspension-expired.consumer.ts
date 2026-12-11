import type { EventEnvelope, SellerSuspensionExpiredPayload } from '@lib/contracts';
import type { ProductIndexWriter } from '@lib/contracts';

import { defineSearchConsumer } from '../search-consumer';

export function handleSuspensionExpired(event: EventEnvelope<SellerSuspensionExpiredPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, true, event.occurred_at);
}

/** search.suspension-expired reads seller.suspension_expired. */
export const suspensionExpiredConsumer = defineSearchConsumer<SellerSuspensionExpiredPayload>('search.suspension-expired', 'seller.suspension_expired', handleSuspensionExpired);
