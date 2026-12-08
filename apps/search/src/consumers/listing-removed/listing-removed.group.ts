import type { ModerationListingRemovedPayload } from '@lib/contracts';

import { handleListingRemoval } from '../shared/listing-removal';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.listing-removed reads moderation.listing.removed. */
export const listingRemovedGroup = defineSearchConsumer<ModerationListingRemovedPayload>('search.listing-removed', 'moderation.listing.removed', handleListingRemoval);
