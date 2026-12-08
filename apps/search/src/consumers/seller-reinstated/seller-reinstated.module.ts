import { sellerReinstatedGroup } from './seller-reinstated.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-seller-reinstated-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildSellerReinstatedConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(sellerReinstatedGroup);
