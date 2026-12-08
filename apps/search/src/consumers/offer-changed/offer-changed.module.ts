import { offerChangedGroup } from './offer-changed.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-offer-changed-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildOfferChangedConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(offerChangedGroup);
