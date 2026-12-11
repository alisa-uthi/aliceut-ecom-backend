import type { EventEnvelope, SellerReinstatedPayload } from '@lib/contracts';
import type { ProductIndexWriter } from '@lib/contracts';

import { defineSearchConsumer } from '../search-consumer';

export function handleSellerReinstated(event: EventEnvelope<SellerReinstatedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, true, event.occurred_at);
}

/** search.seller-reinstated reads seller.reinstated. */
export const sellerReinstatedConsumer = defineSearchConsumer<SellerReinstatedPayload>('search.seller-reinstated', 'seller.reinstated', handleSellerReinstated);
