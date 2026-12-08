/** Name of the product read model (api-design/search.md, Index Mapping). */
export const PRODUCTS_INDEX = 'products';

/** The seller-price currencies: one explicitly typed `display_prices` key each. */
export const SUPPORTED_CURRENCIES = ['USD', 'THB', 'JPY', 'SGD'] as const;
export type V1Currency = (typeof SUPPORTED_CURRENCIES)[number];

export function isSupportedCurrency(code: string): code is V1Currency {
  return (SUPPORTED_CURRENCIES as readonly string[]).includes(code);
}

/**
 * Money is a `scaled_float` with factor 10000: a `long` of ten-thousandths, which holds
 * NUMERIC(19,4) exactly. No monetary field in the index may be `float` or `double`.
 */
const money = { type: 'scaled_float', scaling_factor: 10000 } as const;

const displayPrices = {
  properties: Object.fromEntries(SUPPORTED_CURRENCIES.map((code) => [code, money])),
};

/** Free text that also sorts and aggregates on its exact value. */
const textWithRaw = { type: 'text', fields: { raw: { type: 'keyword' } } } as const;

export interface ProductsIndexDefinition {
  settings: { number_of_shards: number; number_of_replicas: number };
  mappings: Record<string, unknown>;
}

/**
 * The explicit `products` mapping. `dynamic: strict` makes a consumer that starts sending an unknown
 * field fail loudly instead of letting Elasticsearch type its first price as `float`.
 * `category_path` holds category slugs, ancestor to leaf (ADR-0005). There is no rating field (BRD 3.2).
 */
export const PRODUCTS_INDEX_DEFINITION: ProductsIndexDefinition = {
  settings: { number_of_shards: 1, number_of_replicas: 0 },
  mappings: {
    dynamic: 'strict',
    properties: {
      product_id: { type: 'keyword' },
      title: textWithRaw,
      brand: textWithRaw,
      description: { type: 'text' },
      category_id: { type: 'keyword' },
      category_path: { type: 'keyword' },
      status: { type: 'keyword' },
      in_stock: { type: 'boolean' },
      created_at: { type: 'date' },
      images: { type: 'object', enabled: false },
      variants: {
        type: 'nested',
        properties: {
          variant_id: { type: 'keyword' },
          sku: { type: 'keyword' },
          attributes: { type: 'object', enabled: false },
        },
      },
      lowest_offer_id: { type: 'keyword' },
      lowest_offer_price_type: { type: 'keyword' },
      lowest_offer_currency_code: { type: 'keyword' },
      lowest_offer_amount: money,
      lowest_offer_compare_at_amount: money,
      display_prices: displayPrices,
      offers: {
        type: 'nested',
        properties: {
          offer_id: { type: 'keyword' },
          seller_profile_id: { type: 'keyword' },
          seller_name: textWithRaw,
          seller_active: { type: 'boolean' },
          // the envelope occurred_at of the event that last wrote the field beside it; a write older
          // than this is ignored (api-design/search.md, "Ordering guard")
          seller_active_at: { type: 'date' },
          status: { type: 'keyword' },
          status_at: { type: 'date' },
          native_currency_code: { type: 'keyword' },
          amount: money,
          price_type: { type: 'keyword' },
          compare_at_amount: money,
          available_qty: { type: 'integer' },
          available_qty_at: { type: 'date' },
          display_prices: displayPrices,
        },
      },
    },
  },
};
