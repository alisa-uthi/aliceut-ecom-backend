import { handleSuspensionExpired } from './suspension-expired.consumer';
import { envelopeOf, IDS, suspensionExpired } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleSuspensionExpired', () => {
  it('should set the seller offers active on seller.suspension_expired', async () => {
    const writer = new RecordingWriter();
    await handleSuspensionExpired(envelopeOf('seller.suspension_expired', suspensionExpired({ offer_ids: [IDS.offerA, IDS.offerB] }), '2026-12-07T02:00:00.000Z'), writer);
    expect(writer.calls).toEqual([{ method: 'setSellerActive', args: [[IDS.offerA, IDS.offerB], true, '2026-12-07T02:00:00.000Z'] }]);
  });
});
