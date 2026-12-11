import type { EventEnvelope, SellerProfileChangedPayload } from '@lib/contracts';
import type { ProductIndexWriter } from '@lib/contracts';

import { defineSearchConsumer } from '../search-consumer';

export function handleSellerProfileChanged(event: EventEnvelope<SellerProfileChangedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.renameSeller(event.payload.seller_id, event.payload.seller_name);
}

/** search.seller-profile-changed reads seller.profile_changed. */
export const sellerProfileChangedConsumer = defineSearchConsumer<SellerProfileChangedPayload>('search.seller-profile-changed', 'seller.profile_changed', handleSellerProfileChanged);
