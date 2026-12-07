import { handleListingFlagged, handleListingRemoval } from './listing-removal';
import { envelopeOf, IDS, listingFlagged, listingRemoved, listingSoftDeleted } from '../testing/event-fixtures.testing';
import { RecordingWriter } from '../testing/fake-writer.testing';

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

describe('handleListingFlagged', () => {
  it('should keep the entry and set its status to FLAGGED with the event time', async () => {
    const writer = new RecordingWriter();
    await handleListingFlagged(envelopeOf('listing.flagged', listingFlagged(), '2026-12-07T03:00:00.000Z'), writer);
    expect(writer.calls).toEqual([{ method: 'setOfferStatus', args: [IDS.product, IDS.offerA, 'FLAGGED', '2026-12-07T03:00:00.000Z'] }]);
  });
});
