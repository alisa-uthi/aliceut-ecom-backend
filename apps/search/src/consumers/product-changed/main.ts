import 'reflect-metadata';

import { buildProductChangedConsumerModule } from './product-changed.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-product-changed-consumer` image: the `search.product-changed` group on `product.changed`.
void runSearchConsumer(buildProductChangedConsumerModule);
