import type { EventEnvelope, FxRateUpdatedPayload } from '@lib/contracts';

import { isSupportedCurrency } from '../../products-index/products-index.mapping';
import type { FxRate, ProductIndexWriter } from '../writer/product-index-writer';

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
