/** A seller a buyer may see offers from: KYC approved and not suspended (api-design/catalog.md "Seller eligibility"). */
export interface EligibleSeller {
  sellerId: string;
  businessName: string;
}

/** What catalog may ask the seller domain for. The seller app provides it; catalog injects it by token. */
export interface SellerDirectory {
  /** The subset of `sellerIds` that is eligible. An unapproved or suspended seller is simply absent. */
  findEligibleSellers(sellerIds: readonly string[]): Promise<EligibleSeller[]>;
}

export const SELLER_DIRECTORY = Symbol('SELLER_DIRECTORY');
