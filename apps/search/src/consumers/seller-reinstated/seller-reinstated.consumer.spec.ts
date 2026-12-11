import { handleSellerReinstated } from './seller-reinstated.consumer';
import { envelopeOf, IDS, sellerReinstated } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleSellerReinstated', () => {
  it('should set the seller offers active on seller.reinstated', async () => {
    const writer = new RecordingWriter();
    await handleSellerReinstated(envelopeOf('seller.reinstated', sellerReinstated({ offer_ids: [IDS.offerA, IDS.offerB] }), '2026-12-07T02:00:00.000Z'), writer);
    expect(writer.calls).toEqual([{ method: 'setSellerActive', args: [[IDS.offerA, IDS.offerB], true, '2026-12-07T02:00:00.000Z'] }]);
  });
});
