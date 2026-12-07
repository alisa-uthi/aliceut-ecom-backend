/**
 * What a consumer may do to the products index. One method per write shape of
 * api-design/search.md "write mechanisms": a product-level doc merge, a scripted change to one
 * offers[] entry, and scripted by-query changes. Every method is idempotent: redelivering an event
 * leaves the same document. Writes to a field with several writers carry the event's `occurredAt` and
 * are ignored when older than what the entry already holds. Monetary values are decimal strings.
 */
export interface ProductDocument {
  product_id: string;
  title: string;
  brand: string | null;
  description: string | null;
  category_id: string;
  category_path: string[];
  status: string;
  created_at: string;
  images: Array<{ storage_key: string; position: number }>;
  variants: Array<{ variant_id: string; sku: string; attributes: Record<string, unknown> }>;
}

/** The fields offer.changed owns on one offers[] entry (available_qty belongs to inventory). */
export interface OfferEntry {
  offer_id: string;
  seller_profile_id: string;
  seller_name: string;
  seller_active: boolean;
  status: string;
  native_currency_code: string;
  amount: string;
  price_type: 'LIST' | 'SALE';
  compare_at_amount: string | null;
  display_prices: Record<string, string>;
}

export interface FxRate {
  currency_code: string;
  rate: string;
}

export interface ProductIndexWriter {
  /** Partial merge of the product-owned fields; creates the document when absent. */
  upsertProduct(doc: ProductDocument): Promise<void>;
  /** The only write that deletes a document. A missing document is success. */
  deleteProduct(productId: string): Promise<void>;
  /**
   * Replaces this offer's entry (keeping its available_qty), recomputes rollups; creates the document when absent.
   * `occurredAt` is the envelope's ISO-8601 UTC `occurred_at`; it guards seller_active and status against older writes.
   */
  mergeOffer(productId: string, entry: OfferEntry, occurredAt: string): Promise<void>;
  /**
   * Sets the status of this offer's entry, which stays in offers[] (it is excluded from the rollups while not ACTIVE).
   * Ignored when the entry already holds a newer status. Creates nothing; a missing document or entry is success.
   */
  setOfferStatus(productId: string, offerId: string, status: string, occurredAt: string): Promise<void>;
  /** Deletes this offer's entry (permanent removal) and recomputes rollups. Creates nothing; a missing document is success. */
  removeOffer(productId: string, offerId: string): Promise<void>;
  /** Writes an absolute available_qty on this offer's entry and recomputes in_stock; creates the document when absent. */
  setAvailability(productId: string, offerId: string, availableQty: number, occurredAt: string): Promise<void>;
  /** Sets seller_active on every entry of the named offers and recomputes rollups. Creates nothing. */
  setSellerActive(offerIds: readonly string[], active: boolean, occurredAt: string): Promise<void>;
  /** Sets seller_name on every entry of this seller. Nothing else. Creates nothing. */
  renameSeller(sellerProfileId: string, sellerName: string): Promise<void>;
  /** Refreshes display_prices on entries whose native currency is baseCurrency, then rollups. Creates nothing. */
  applyFxRates(baseCurrency: string, rates: readonly FxRate[]): Promise<void>;
}
