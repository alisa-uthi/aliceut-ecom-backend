import type { FxRateUpdatedPayload } from '@lib/contracts';

import { handleFxRateUpdated } from './fx-rate-updated.handler';
import { defineSearchConsumer } from '../shared/search-consumer';

/** search.fx-rate-updated reads fx_rate.updated. */
export const fxRateUpdatedGroup = defineSearchConsumer<FxRateUpdatedPayload>('search.fx-rate-updated', 'fx_rate.updated', handleFxRateUpdated);
