/**
 * UUIDv5 namespace for the Kafka key of `fx_rate.updated`: the aggregate id of each base currency is
 * `uuidv5(<ISO code>, FX_RATE_EVENT_NAMESPACE)`. A fixed constant, never read from config, so the key
 * (and with it the partition) of a given base never changes (spec decision 3).
 */
export const FX_RATE_EVENT_NAMESPACE = '7c2f3a64-5b1e-5a0c-9d3e-0e1f6a2b8c41';

export const FX_RATE_UPDATED_TOPIC = 'fx_rate.updated';
