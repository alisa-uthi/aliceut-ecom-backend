/**
 * The price types V1 stores (data-model-erd.md section 4). The column is plain TEXT, so this constant,
 * not the database, is the list of allowed values (ADR-0035). There is no `B2B_TIER` and no quantity
 * break: an account type or a quantity is never an input to price resolution (BRD FR-P-06b).
 */
export const PriceType = {
  LIST: 'LIST',
  SALE: 'SALE',
} as const;

export type PriceType = (typeof PriceType)[keyof typeof PriceType];
