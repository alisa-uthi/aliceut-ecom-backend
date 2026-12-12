/**
 * The slice of an offer another domain may read (cart lines). `status` is the `offer_status` vocabulary
 * (ACTIVE, INACTIVE, REMOVED, FLAGGED); an offer whose product is no longer ACTIVE is reported as REMOVED.
 */
export interface OfferSummary {
  offerId: string;
  sellerProfileId: string;
  nativeCurrencyCode: string;
  status: string;
  productTitle: string;
  variantLabel: string | null;
}

/** What the cart may ask the catalog domain for. The catalog app provides it; the cart injects it by token. */
export interface OfferSummaryReader {
  /** One summary per offer id that exists, in any status. An unknown id is simply absent from the result. */
  findOffers(offerIds: readonly string[]): Promise<Map<string, OfferSummary>>;
}

export const CATALOG_OFFER_SUMMARY_READER = Symbol('CATALOG_OFFER_SUMMARY_READER');
