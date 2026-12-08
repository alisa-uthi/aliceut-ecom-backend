import { productChangedGroup } from './product-changed.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-product-changed-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildProductChangedConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(productChangedGroup);
