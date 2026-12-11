import type { EventEnvelope, SellerSuspendedPayload } from '@lib/contracts';
import type { ProductIndexWriter } from '@lib/contracts';

import { defineSearchConsumer } from '../search-consumer';

export function handleSellerSuspended(event: EventEnvelope<SellerSuspendedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, false, event.occurred_at);
}

/** search.seller-suspended reads seller.suspended. */
export const sellerSuspendedConsumer = defineSearchConsumer<SellerSuspendedPayload>('search.seller-suspended', 'seller.suspended', handleSellerSuspended);
