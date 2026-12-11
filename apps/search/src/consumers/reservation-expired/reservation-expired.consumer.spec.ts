import { handleReservationExpired } from './reservation-expired.consumer';
import { envelopeOf, IDS, reservationExpired } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleReservationExpired', () => {
  it('should write the absolute available quantity', async () => {
    const writer = new RecordingWriter();
    await handleReservationExpired(envelopeOf('inventory.reservation_expired', reservationExpired(), '2026-12-07T02:00:00.000Z'), writer);
    expect(writer.calls).toEqual([{ method: 'setAvailability', args: [IDS.product, IDS.offerA, 8, '2026-12-07T02:00:00.000Z'] }]);
  });
});
