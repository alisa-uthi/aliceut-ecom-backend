import { handleSellerProfileChanged } from './seller-profile-changed.consumer';
import { envelopeOf, IDS, sellerProfileChanged } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleSellerProfileChanged', () => {
  it('should rename the seller on seller.profile_changed', async () => {
    const writer = new RecordingWriter();
    await handleSellerProfileChanged(
      envelopeOf('seller.profile_changed', sellerProfileChanged({ seller_id: IDS.sellerA, seller_name: 'Renamed' })),
      writer,
    );
    expect(writer.calls).toEqual([{ method: 'renameSeller', args: [IDS.sellerA, 'Renamed'] }]);
  });
});
