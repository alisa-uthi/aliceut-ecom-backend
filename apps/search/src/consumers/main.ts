import 'reflect-metadata';

import { findSearchConsumer } from './registry';
import { runSearchConsumer } from './run-search-consumer';
import { SearchConsumerModule } from './search-consumer.module';

// Entry of the `search-consumer` image. CONSUMER_GROUP (e.g. `search.product-changed`) picks the one group this process runs.
const group = findSearchConsumer(process.env['CONSUMER_GROUP']);
void runSearchConsumer(() => SearchConsumerModule.register(group));
