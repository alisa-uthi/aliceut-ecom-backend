import type { SellerSuspendedPayload } from '@lib/contracts';

import { handleSellerSuspended } from './seller-suspended.handler';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.seller-suspended reads seller.suspended. */
export const sellerSuspendedGroup = defineSearchConsumer<SellerSuspendedPayload>('search.seller-suspended', 'seller.suspended', handleSellerSuspended);
