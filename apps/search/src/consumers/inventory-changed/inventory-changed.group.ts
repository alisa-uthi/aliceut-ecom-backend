import type { InventoryChangedPayload } from '@lib/contracts';

import { handleInventoryChanged } from './inventory-changed.handler';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.inventory-changed reads inventory.changed. */
export const inventoryChangedGroup = defineSearchConsumer<InventoryChangedPayload>('search.inventory-changed', 'inventory.changed', handleInventoryChanged);
