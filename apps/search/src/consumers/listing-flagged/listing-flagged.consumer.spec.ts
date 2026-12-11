import { handleListingFlagged } from './listing-flagged.consumer';
import { envelopeOf, IDS, listingFlagged } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleListingFlagged', () => {
  it('should keep the entry and set its status to FLAGGED with the event time', async () => {
    const writer = new RecordingWriter();
    await handleListingFlagged(envelopeOf('listing.flagged', listingFlagged(), '2026-12-07T03:00:00.000Z'), writer);
    expect(writer.calls).toEqual([{ method: 'setOfferStatus', args: [IDS.product, IDS.offerA, 'FLAGGED', '2026-12-07T03:00:00.000Z'] }]);
  });
});
