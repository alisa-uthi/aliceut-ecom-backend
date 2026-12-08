import { listingRemovedGroup } from './listing-removed.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-listing-removed-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildListingRemovedConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(listingRemovedGroup);
