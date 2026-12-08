import 'reflect-metadata';

import { buildSellerReinstatedConsumerModule } from './seller-reinstated.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-seller-reinstated-consumer` image: the `search.seller-reinstated` group on `seller.reinstated`.
void runSearchConsumer(buildSellerReinstatedConsumerModule);
