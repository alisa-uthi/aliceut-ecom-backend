import type { ListingSoftDeletedPayload } from '@lib/contracts';

import { handleListingRemoval } from './listing-removal';
import { defineSearchConsumer } from '../search-consumer';

/** search.listing-soft-deleted reads listing.soft_deleted. */
export const listingSoftDeletedConsumer = defineSearchConsumer<ListingSoftDeletedPayload>('search.listing-soft-deleted', 'listing.soft_deleted', handleListingRemoval);
