import { envelopeOf, IDS, listingFlagged, listingRemoved, listingSoftDeleted } from '../event-fixtures.testing';
import { RecordingWriter } from '../fake-writer.testing';
import { handleListingRemoval } from './listing-removal';

describe('handleListingRemoval', () => {
  it.each([
    ['listing.flagged', listingFlagged()],
    ['moderation.listing.removed', listingRemoved()],
    ['listing.soft_deleted', listingSoftDeleted()],
  ])('should remove the offer from its product on %s', async (eventType, payload) => {
    const writer = new RecordingWriter();
    await handleListingRemoval(envelopeOf(eventType, payload), writer);
    expect(writer.calls).toEqual([{ method: 'removeOffer', args: [IDS.product, IDS.offerA] }]);
  });
});
