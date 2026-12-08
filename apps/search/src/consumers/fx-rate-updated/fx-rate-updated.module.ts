import { fxRateUpdatedGroup } from './fx-rate-updated.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-fx-rate-updated-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildFxRateUpdatedConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(fxRateUpdatedGroup);
