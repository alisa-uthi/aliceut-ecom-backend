import { handleSellerSuspended } from './seller-suspended.consumer';
import { envelopeOf, IDS, sellerSuspended } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleSellerSuspended', () => {
  it('should set the seller offers deactivated on seller.suspended', async () => {
    const writer = new RecordingWriter();
    await handleSellerSuspended(envelopeOf('seller.suspended', sellerSuspended({ offer_ids: [IDS.offerA, IDS.offerB] }), '2026-12-07T02:00:00.000Z'), writer);
    expect(writer.calls).toEqual([{ method: 'setSellerActive', args: [[IDS.offerA, IDS.offerB], false, '2026-12-07T02:00:00.000Z'] }]);
  });
});
