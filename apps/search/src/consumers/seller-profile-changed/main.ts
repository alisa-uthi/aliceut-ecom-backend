import 'reflect-metadata';

import { buildSellerProfileChangedConsumerModule } from './seller-profile-changed.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-seller-profile-changed-consumer` image: the `search.seller-profile-changed` group on `seller.profile_changed`.
void runSearchConsumer(buildSellerProfileChangedConsumerModule);
