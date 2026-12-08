import { inventoryChangedGroup } from './inventory-changed.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-inventory-changed-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildInventoryChangedConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(inventoryChangedGroup);
