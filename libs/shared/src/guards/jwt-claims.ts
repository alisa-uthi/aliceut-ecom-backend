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
  /** Unix seconds; a token with `iat` at or before it is revoked. Null if none. */
  getRevokeBefore(userId: string): Promise<number | null>;
}
export const TOKEN_REVOCATION_STORE = Symbol('TokenRevocationStore');

/**
 * Port for the write side of the same key: identity bumps it on refresh-token reuse (auth-jwt-design 1.4),
 * seller and admin on a status change (10.2). One Redis adapter implements both ports.
 */
export interface TokenRevoker {
  /** Revokes every access token of this user issued at or before `unixSeconds` (default: now). */
  revokeBefore(userId: string, unixSeconds?: number): Promise<void>;
}
export const TOKEN_REVOKER = Symbol('TokenRevoker');

/** Access token max lifetime (900 s) plus a 60 s clock-skew buffer (auth-jwt-design 10.1). */
export const REVOKE_BEFORE_TTL_SECONDS = 960;
export const revokeBeforeKey = (userId: string): string => `auth:revoke_before:${userId}`;
