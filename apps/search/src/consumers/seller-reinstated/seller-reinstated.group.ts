import type { SellerReinstatedPayload } from '@lib/contracts';

import { handleSellerReinstated } from './seller-reinstated.handler';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.seller-reinstated reads seller.reinstated. */
export const sellerReinstatedGroup = defineSearchConsumer<SellerReinstatedPayload>('search.seller-reinstated', 'seller.reinstated', handleSellerReinstated);
