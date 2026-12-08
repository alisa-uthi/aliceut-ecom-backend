import type { SellerSuspensionExpiredPayload } from '@lib/contracts';

import { handleSuspensionExpired } from './suspension-expired.handler';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.suspension-expired reads seller.suspension_expired. */
export const suspensionExpiredGroup = defineSearchConsumer<SellerSuspensionExpiredPayload>('search.suspension-expired', 'seller.suspension_expired', handleSuspensionExpired);
