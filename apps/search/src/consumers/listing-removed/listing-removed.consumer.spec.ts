import { handleListingRemoved } from './listing-removed.consumer';
import { envelopeOf, IDS, listingRemoved } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleListingRemoved', () => {
  it('should delete the offer entry from its product on moderation.listing.removed', async () => {
    const writer = new RecordingWriter();
    await handleListingRemoved(envelopeOf('moderation.listing.removed', listingRemoved()), writer);
    expect(writer.calls).toEqual([{ method: 'removeOffer', args: [IDS.product, IDS.offerA] }]);
  });
});
