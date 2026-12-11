import { handleListingSoftDeleted } from './listing-soft-deleted.consumer';
import { envelopeOf, IDS, listingSoftDeleted } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleListingSoftDeleted', () => {
  it('should delete the offer entry from its product on listing.soft_deleted', async () => {
    const writer = new RecordingWriter();
    await handleListingSoftDeleted(envelopeOf('listing.soft_deleted', listingSoftDeleted()), writer);
    expect(writer.calls).toEqual([{ method: 'removeOffer', args: [IDS.product, IDS.offerA] }]);
  });
});
