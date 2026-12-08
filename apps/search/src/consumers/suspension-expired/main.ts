import 'reflect-metadata';

import { buildSuspensionExpiredConsumerModule } from './suspension-expired.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-suspension-expired-consumer` image: the `search.suspension-expired` group on `seller.suspension_expired`.
void runSearchConsumer(buildSuspensionExpiredConsumerModule);
