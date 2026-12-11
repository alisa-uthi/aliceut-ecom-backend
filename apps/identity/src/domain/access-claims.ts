import type { JwtClaims } from '@lib/shared';

export interface ClaimsUser {
  id: string;
  roles: readonly string[];
  emailVerified: boolean;
  accountType: string;
}

export interface ClaimsSeller {
  kycStatus: string;
  suspensionStatus: string;
}

const KNOWN_ROLES = ['BUYER', 'SELLER', 'ADMIN'] as const;
const KYC_STATUSES = ['PENDING_KYC', 'APPROVED', 'REJECTED'] as const;

type RoleClaim = JwtClaims['roles'][number];
type KycClaim = NonNullable<JwtClaims['seller_kyc_status']>;

/**
 * The access-token body without `iat`/`exp` (auth-jwt-design 1.1). `account_type` is null for a non-buyer and the seller
 * claims are null for a non-seller. An unrecognised seller status degrades to the restrictive reading (no KYC standing,
 * SUSPENDED) so a vocabulary drift can never widen access.
 */
export function buildAccessClaims(user: ClaimsUser, seller: ClaimsSeller | null): Omit<JwtClaims, 'iat' | 'exp'> {
  const roles = KNOWN_ROLES.filter((r): r is RoleClaim => user.roles.includes(r));
  const isBuyer = roles.includes('BUYER');
  const sellerStanding = roles.includes('SELLER') ? seller : null;
  return {
    sub: user.id,
    roles,
    email_verified: user.emailVerified,
    account_type: isBuyer ? (user.accountType === 'B2B' ? 'B2B' : 'B2C') : null,
    seller_kyc_status: sellerStanding === null ? null : ((KYC_STATUSES as readonly string[]).includes(sellerStanding.kycStatus) ? (sellerStanding.kycStatus as KycClaim) : null),
    seller_suspension_status: sellerStanding === null ? null : sellerStanding.suspensionStatus === 'ACTIVE' ? 'ACTIVE' : 'SUSPENDED',
  };
}
