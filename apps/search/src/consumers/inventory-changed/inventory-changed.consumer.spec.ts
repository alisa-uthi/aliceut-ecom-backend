import { handleInventoryChanged } from './inventory-changed.consumer';
import { envelopeOf, IDS, inventoryChanged } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleInventoryChanged', () => {
  it('should write the absolute available quantity', async () => {
    const writer = new RecordingWriter();
    await handleInventoryChanged(envelopeOf('inventory.changed', inventoryChanged({ available_qty: 7 }), '2026-12-07T01:00:00.000Z'), writer);
    expect(writer.calls).toEqual([{ method: 'setAvailability', args: [IDS.product, IDS.offerA, 7, '2026-12-07T01:00:00.000Z'] }]);
  });

  it('should write nothing for a SHIPMENT, which does not move availability', async () => {
    const writer = new RecordingWriter();
    await handleInventoryChanged(envelopeOf('inventory.changed', inventoryChanged({ change_reason: 'SHIPMENT' })), writer);
    expect(writer.calls).toEqual([]);
  });

  it('should dead-letter an UNKNOWN change_reason', async () => {
    await expect(
      handleInventoryChanged(envelopeOf('inventory.changed', inventoryChanged({ change_reason: 'UNKNOWN' })), new RecordingWriter()),
    ).rejects.toMatchObject({ retryable: false });
  });
});
