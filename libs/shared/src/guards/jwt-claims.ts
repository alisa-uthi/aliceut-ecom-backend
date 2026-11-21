/** Decoded access-token payload (auth-jwt-design 1.1). */
export type Role = 'BUYER' | 'SELLER' | 'ADMIN';

export interface JwtClaims {
  sub: string;
  roles: Role[];
  email_verified: boolean;
  account_type: 'B2C' | 'B2B' | null;
  seller_kyc_status: 'PENDING_KYC' | 'APPROVED' | 'REJECTED' | null;
  seller_suspension_status: 'ACTIVE' | 'SUSPENDED' | null;
  iat: number;
  exp: number;
}

/** Express request after JwtAuthGuard has attached the claims. */
export interface AuthenticatedRequest {
  user?: JwtClaims;
}

/**
 * Port for the revocation check JwtAuthGuard performs (`auth:revoke_before:{sub}` in Redis,
 * auth-jwt-design 10). The Redis adapter and the guard itself belong with `identity`.
 */
export interface TokenRevocationStore {
  /** Unix seconds before which tokens for this user are revoked, or null if none. */
  getRevokeBefore(userId: string): Promise<number | null>;
}
export const TOKEN_REVOCATION_STORE = Symbol('TokenRevocationStore');
