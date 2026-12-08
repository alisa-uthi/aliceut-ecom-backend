import 'reflect-metadata';

import { buildOfferChangedConsumerModule } from './offer-changed.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-offer-changed-consumer` image: the `search.offer-changed` group on `offer.changed`.
void runSearchConsumer(buildOfferChangedConsumerModule);
