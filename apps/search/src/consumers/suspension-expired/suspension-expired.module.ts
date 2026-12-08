import { suspensionExpiredGroup } from './suspension-expired.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-suspension-expired-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildSuspensionExpiredConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(suspensionExpiredGroup);
