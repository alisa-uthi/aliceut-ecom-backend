import type { InventoryReservationExpiredPayload } from '@lib/contracts';

import { handleReservationExpired } from './reservation-expired.handler';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.reservation-expired reads inventory.reservation_expired. */
export const reservationExpiredGroup = defineSearchConsumer<InventoryReservationExpiredPayload>('search.reservation-expired', 'inventory.reservation_expired', handleReservationExpired);
