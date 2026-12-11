/**
 * Identity embeds the seller's standing in the access token (auth-jwt-design 1.1) but does not own the data: the seller
 * domain does. This port is what identity reads at login and refresh; the composition root binds an implementation.
 * Values are the seller_kyc_status and seller_suspension_status vocabularies of the ERD.
 */
export interface SellerClaimsStatus {
  kycStatus: string;
  suspensionStatus: string;
}

export interface SellerClaimsReader {
  /** The seller profile standing of this user, or null when the user has no seller profile. */
  findByUserId(userId: string): Promise<SellerClaimsStatus | null>;
}

export const SELLER_CLAIMS_READER = Symbol('SELLER_CLAIMS_READER');
