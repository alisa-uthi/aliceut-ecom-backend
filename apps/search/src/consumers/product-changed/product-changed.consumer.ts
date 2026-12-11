import type { EventEnvelope, ProductChangedPayload } from '@lib/contracts';
import type { ProductDocument, ProductIndexWriter } from '@lib/contracts';
import { SearchIndexingError } from '@lib/contracts';

import { defineSearchConsumer } from '../search-consumer';

function parseAttributes(raw: string, eventId: string): Record<string, unknown> {
  if (raw.trim() === '') {
    return {}; // a variant with no attributes
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // falls through to the error below
  }
  throw new SearchIndexingError(`product.changed ${eventId}: a variant's attributes are not a JSON object`, false);
}

/** product.changed: the only event that creates-or-merges product fields, and the only one that deletes. */
export async function handleProductChanged(event: EventEnvelope<ProductChangedPayload>, writer: ProductIndexWriter): Promise<void> {
  const p = event.payload;
  switch (p.change_type) {
    case 'REMOVED':
      await writer.deleteProduct(p.product_id);
      return;
    case 'CREATED':
    case 'UPDATED': {
      const doc: ProductDocument = {
        product_id: p.product_id,
        title: p.title,
        brand: p.brand,
        description: p.description,
        category_id: p.category_id,
        category_path: p.category_path,
        status: p.status,
        created_at: p.created_at,
        images: p.images.map((image) => ({ storage_key: image.storage_key, position: image.position })),
        variants: p.variants.map((variant) => ({
          variant_id: variant.variant_id,
          sku: variant.sku,
          attributes: parseAttributes(variant.attributes, event.event_id),
        })),
      };
      await writer.upsertProduct(doc);
      return;
    }
    default:
      throw new SearchIndexingError(`product.changed ${event.event_id} carries change_type ${p.change_type}, which has no defined effect`, false);
  }
}

/** search.product-changed reads product.changed. */
export const productChangedConsumer = defineSearchConsumer<ProductChangedPayload>('search.product-changed', 'product.changed', handleProductChanged);
