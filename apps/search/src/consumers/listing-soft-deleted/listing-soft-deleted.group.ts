import type { ListingSoftDeletedPayload } from '@lib/contracts';

import { handleListingRemoval } from '../shared/listing-removal';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.listing-soft-deleted reads listing.soft_deleted. */
export const listingSoftDeletedGroup = defineSearchConsumer<ListingSoftDeletedPayload>('search.listing-soft-deleted', 'listing.soft_deleted', handleListingRemoval);
