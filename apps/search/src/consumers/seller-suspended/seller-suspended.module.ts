import { sellerSuspendedGroup } from './seller-suspended.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-seller-suspended-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildSellerSuspendedConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(sellerSuspendedGroup);
