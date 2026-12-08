import type { SellerProfileChangedPayload } from '@lib/contracts';

import { handleSellerProfileChanged } from './seller-profile-changed.handler';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.seller-profile-changed reads seller.profile_changed. */
export const sellerProfileChangedGroup = defineSearchConsumer<SellerProfileChangedPayload>('search.seller-profile-changed', 'seller.profile_changed', handleSellerProfileChanged);
