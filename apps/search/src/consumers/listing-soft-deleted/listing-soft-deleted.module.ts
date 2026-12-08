import { listingSoftDeletedGroup } from './listing-soft-deleted.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-listing-soft-deleted-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildListingSoftDeletedConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(listingSoftDeletedGroup);
