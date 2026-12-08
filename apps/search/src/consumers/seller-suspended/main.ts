import 'reflect-metadata';

import { buildSellerSuspendedConsumerModule } from './seller-suspended.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-seller-suspended-consumer` image: the `search.seller-suspended` group on `seller.suspended`.
void runSearchConsumer(buildSellerSuspendedConsumerModule);
