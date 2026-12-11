import 'reflect-metadata';

import { buildInventoryChangedConsumerModule } from './inventory-changed.module';
import { runSearchConsumer } from '../run-search-consumer';

// Entry of the `search-inventory-changed-consumer` image: the `search.inventory-changed` group on `inventory.changed`.
void runSearchConsumer(buildInventoryChangedConsumerModule);
