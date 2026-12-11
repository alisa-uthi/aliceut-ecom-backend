import { handleListingRemoval } from './listing-removal';
import { envelopeOf, IDS, listingRemoved, listingSoftDeleted } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleListingRemoval', () => {
  it.each([
    ['moderation.listing.removed', listingRemoved()],
    ['listing.soft_deleted', listingSoftDeleted()],
  ])('should delete the offer entry from its product on %s', async (eventType, payload) => {
    const writer = new RecordingWriter();
    await handleListingRemoval(envelopeOf(eventType, payload), writer);
    expect(writer.calls).toEqual([{ method: 'removeOffer', args: [IDS.product, IDS.offerA] }]);
  });
});
