import type { ProductChangedPayload } from '@lib/contracts';

import { handleProductChanged } from './product-changed.handler';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.product-changed reads product.changed. */
export const productChangedGroup = defineSearchConsumer<ProductChangedPayload>('search.product-changed', 'product.changed', handleProductChanged);
