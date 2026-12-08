import { reservationExpiredGroup } from './reservation-expired.group';
import { SearchConsumerModule } from '../shared/search-consumer.module';

/** Root module of the `search-reservation-expired-consumer` process. Built at start-up: it loads and validates the environment. */
export const buildReservationExpiredConsumerModule = (): ReturnType<typeof SearchConsumerModule.register> => SearchConsumerModule.register(reservationExpiredGroup);
