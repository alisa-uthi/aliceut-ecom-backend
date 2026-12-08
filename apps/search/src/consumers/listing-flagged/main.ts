import 'reflect-metadata';

import { buildListingFlaggedConsumerModule } from './listing-flagged.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-listing-flagged-consumer` image: the `search.listing-flagged` group on `listing.flagged`.
void runSearchConsumer(buildListingFlaggedConsumerModule);
