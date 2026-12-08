import { sellerProfileChangedGroup } from './seller-profile-changed.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-seller-profile-changed-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildSellerProfileChangedConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(sellerProfileChangedGroup);
