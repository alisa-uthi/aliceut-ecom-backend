import 'reflect-metadata';

import { buildListingSoftDeletedConsumerModule } from './listing-soft-deleted.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-listing-soft-deleted-consumer` image: the `search.listing-soft-deleted` group on `listing.soft_deleted`.
void runSearchConsumer(buildListingSoftDeletedConsumerModule);
