import { handleSellerProfileChanged, handleSellerReinstated, handleSellerSuspended, handleSuspensionExpired } from './seller';
import { envelopeOf, IDS, sellerProfileChanged, sellerReinstated, sellerSuspended, suspensionExpired } from '../testing/event-fixtures.testing';
import { RecordingWriter } from '../testing/fake-writer.testing';

describe('seller handlers', () => {
  it('should deactivate the seller offers on seller.suspended', async () => {
    const writer = new RecordingWriter();
    await handleSellerSuspended(envelopeOf('seller.suspended', sellerSuspended({ offer_ids: [IDS.offerA, IDS.offerB] }), '2026-12-07T02:00:00.000Z'), writer);
    expect(writer.calls).toEqual([{ method: 'setSellerActive', args: [[IDS.offerA, IDS.offerB], false, '2026-12-07T02:00:00.000Z'] }]);
  });

  it('should reactivate the seller offers on seller.reinstated', async () => {
    const writer = new RecordingWriter();
    await handleSellerReinstated(envelopeOf('seller.reinstated', sellerReinstated({ offer_ids: [IDS.offerA, IDS.offerB] }), '2026-12-07T02:00:00.000Z'), writer);
    expect(writer.calls).toEqual([{ method: 'setSellerActive', args: [[IDS.offerA, IDS.offerB], true, '2026-12-07T02:00:00.000Z'] }]);
  });

  it('should reactivate the seller offers on seller.suspension_expired', async () => {
    const writer = new RecordingWriter();
    await handleSuspensionExpired(envelopeOf('seller.suspension_expired', suspensionExpired({ offer_ids: [IDS.offerA, IDS.offerB] }), '2026-12-07T02:00:00.000Z'), writer);
    expect(writer.calls).toEqual([{ method: 'setSellerActive', args: [[IDS.offerA, IDS.offerB], true, '2026-12-07T02:00:00.000Z'] }]);
  });

  it('should rename the seller on seller.profile_changed', async () => {
    const writer = new RecordingWriter();
    await handleSellerProfileChanged(
      envelopeOf('seller.profile_changed', sellerProfileChanged({ seller_id: IDS.sellerA, seller_name: 'Renamed' })),
      writer,
    );
    expect(writer.calls).toEqual([{ method: 'renameSeller', args: [IDS.sellerA, 'Renamed'] }]);
  });
});
