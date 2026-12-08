import 'reflect-metadata';

import { buildFxRateUpdatedConsumerModule } from './fx-rate-updated.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-fx-rate-updated-consumer` image: the `search.fx-rate-updated` group on `fx_rate.updated`.
void runSearchConsumer(buildFxRateUpdatedConsumerModule);
