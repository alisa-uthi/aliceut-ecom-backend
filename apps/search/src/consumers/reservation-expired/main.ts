import 'reflect-metadata';

import { buildReservationExpiredConsumerModule } from './reservation-expired.module';
import { runSearchConsumer } from '../shared/run-search-consumer';

// Entry of the `search-reservation-expired-consumer` image: the `search.reservation-expired` group on `inventory.reservation_expired`.
void runSearchConsumer(buildReservationExpiredConsumerModule);
