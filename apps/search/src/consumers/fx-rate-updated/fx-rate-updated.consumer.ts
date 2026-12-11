import type { EventEnvelope, FxRateUpdatedPayload } from '@lib/contracts';
import type { FxRate, ProductIndexWriter } from '@lib/contracts';

import { isSupportedCurrency } from '../../index/products-index.mapping';
import { defineSearchConsumer } from '../search-consumer';

/** fx_rate.updated: display prices only, never order repricing. Only V1 currencies are indexed. */
export async function handleFxRateUpdated(event: EventEnvelope<FxRateUpdatedPayload>, writer: ProductIndexWriter): Promise<void> {
  const base = event.payload.base_currency;
  if (!isSupportedCurrency(base)) {
    return;
  }
  const rates: FxRate[] = event.payload.rates
    .filter((rate) => isSupportedCurrency(rate.currency_code) && rate.currency_code !== base)
    .map((rate) => ({ currency_code: rate.currency_code, rate: rate.rate }));
  if (rates.length === 0) {
    return;
  }
  await writer.applyFxRates(base, rates);
}

/** search.fx-rate-updated reads fx_rate.updated. */
export const fxRateUpdatedConsumer = defineSearchConsumer<FxRateUpdatedPayload>('search.fx-rate-updated', 'fx_rate.updated', handleFxRateUpdated);
