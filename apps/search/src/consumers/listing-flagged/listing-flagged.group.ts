import type { ListingFlaggedPayload } from '@lib/contracts';

import { handleListingFlagged } from './listing-flagged.handler';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.listing-flagged reads listing.flagged. */
export const listingFlaggedGroup = defineSearchConsumer<ListingFlaggedPayload>('search.listing-flagged', 'listing.flagged', handleListingFlagged);
