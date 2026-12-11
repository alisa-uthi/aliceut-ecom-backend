import { handleProductChanged } from './product-changed.consumer';
import { envelopeOf, IDS, productChanged } from '../../testing/event-fixtures.testing';
import { RecordingWriter } from '../../testing/fake-writer.testing';

describe('handleProductChanged', () => {
  it('should upsert only the fields Catalog owns and parse variant attributes', async () => {
    const writer = new RecordingWriter();
    await handleProductChanged(envelopeOf('product.changed', productChanged()), writer);

    expect(writer.calls).toEqual([
      {
        method: 'upsertProduct',
        args: [
          {
            product_id: IDS.product,
            title: 'Headphones',
            brand: 'Acme',
            description: null,
            category_id: IDS.category,
            category_path: ['electronics', 'audio'],
            status: 'ACTIVE',
            created_at: '2026-12-07T00:00:00.000Z',
            images: [{ storage_key: 'products/1.jpg', position: 0 }],
            variants: [{ variant_id: IDS.variant, sku: 'SKU-1', attributes: { color: 'black' } }],
          },
        ],
      },
    ]);
  });

  it('should delete the document for change_type REMOVED', async () => {
    const writer = new RecordingWriter();
    await handleProductChanged(envelopeOf('product.changed', productChanged({ change_type: 'REMOVED' })), writer);
    expect(writer.calls).toEqual([{ method: 'deleteProduct', args: [IDS.product] }]);
  });

  it('should dead-letter an UNKNOWN change_type instead of guessing', async () => {
    const writer = new RecordingWriter();
    await expect(handleProductChanged(envelopeOf('product.changed', productChanged({ change_type: 'UNKNOWN' })), writer)).rejects.toMatchObject({
      retryable: false,
    });
    expect(writer.calls).toEqual([]);
  });

  it('should dead-letter variant attributes that are not JSON', async () => {
    const payload = productChanged({ variants: [{ variant_id: IDS.variant, sku: 'S', attributes: '{not json' }] });
    await expect(handleProductChanged(envelopeOf('product.changed', payload), new RecordingWriter())).rejects.toMatchObject({ retryable: false });
  });

  it.each(['', '   '])('should treat empty attributes %j as an empty object', async (attributes) => {
    const writer = new RecordingWriter();
    const payload = productChanged({ variants: [{ variant_id: IDS.variant, sku: 'S', attributes }] });
    await handleProductChanged(envelopeOf('product.changed', payload), writer);
    const doc = writer.calls[0]?.args[0] as { variants: Array<{ attributes: unknown }> };
    expect(doc.variants[0]?.attributes).toEqual({});
  });

  it.each(['[1,2]', '"text"', '42', 'null'])('should dead-letter attributes %s that are not an object', async (attributes) => {
    const payload = productChanged({ variants: [{ variant_id: IDS.variant, sku: 'S', attributes }] });
    await expect(handleProductChanged(envelopeOf('product.changed', payload), new RecordingWriter())).rejects.toMatchObject({ retryable: false });
  });
});
