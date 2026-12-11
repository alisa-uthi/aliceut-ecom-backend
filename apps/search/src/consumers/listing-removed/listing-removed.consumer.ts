import type { ModerationListingRemovedPayload } from '@lib/contracts';

import { handleListingRemoval } from './listing-removal';
import { defineSearchConsumer } from '../search-consumer';

/** search.listing-removed reads moderation.listing.removed. */
export const listingRemovedConsumer = defineSearchConsumer<ModerationListingRemovedPayload>('search.listing-removed', 'moderation.listing.removed', handleListingRemoval);
