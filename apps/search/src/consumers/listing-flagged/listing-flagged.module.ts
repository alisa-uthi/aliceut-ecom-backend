import { listingFlaggedGroup } from './listing-flagged.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-listing-flagged-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildListingFlaggedConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(listingFlaggedGroup);
