import 'reflect-metadata';

import { buildListingRemovedConsumerModule } from './listing-removed.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-listing-removed-consumer` image: the `search.listing-removed` group on `moderation.listing.removed`.
void runSearchConsumer(buildListingRemovedConsumerModule);
