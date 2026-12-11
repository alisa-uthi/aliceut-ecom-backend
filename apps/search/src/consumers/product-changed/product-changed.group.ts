import type { ProductChangedPayload } from '@lib/contracts';

import { handleProductChanged } from './product-changed.handler';
import { defineSearchConsumer } from '../search-consumer';

/** search.product-changed reads product.changed. */
export const productChangedGroup = defineSearchConsumer<ProductChangedPayload>('search.product-changed', 'product.changed', handleProductChanged);
