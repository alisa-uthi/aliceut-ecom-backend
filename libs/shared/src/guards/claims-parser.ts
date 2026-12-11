import type { JwtClaims, Role } from './jwt-claims';

const ROLES: readonly string[] = ['BUYER', 'SELLER', 'ADMIN'];
const KYC: readonly string[] = ['PENDING_KYC', 'APPROVED', 'REJECTED'];
const SUSPENSION: readonly string[] = ['ACTIVE', 'SUSPENDED'];
const ACCOUNT: readonly string[] = ['B2C', 'B2B'];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNullOr = (allowed: readonly string[], v: unknown): boolean => v === null || (typeof v === 'string' && allowed.includes(v));

/**
 * Validates a verified token payload against auth-jwt-design 1.1 and returns it typed, or null when any claim is
 * missing or malformed. A signature proves who minted the token, not that its shape is one a guard may trust, so
 * the guard never reads an unchecked claim.
 */
export function parseAccessClaims(payload: unknown): JwtClaims | null {
  if (!isRecord(payload)) {
    return null;
  }
  const { sub, roles, email_verified, account_type, seller_kyc_status, seller_suspension_status, iat, exp } = payload;
  if (typeof sub !== 'string' || sub.length === 0 || typeof email_verified !== 'boolean') {
    return null;
  }
  if (!Array.isArray(roles) || roles.length === 0 || !roles.every((r) => typeof r === 'string' && ROLES.includes(r))) {
    return null;
  }
  if (!isNullOr(ACCOUNT, account_type) || !isNullOr(KYC, seller_kyc_status) || !isNullOr(SUSPENSION, seller_suspension_status)) {
    return null;
  }
  if (typeof iat !== 'number' || !Number.isFinite(iat) || typeof exp !== 'number' || !Number.isFinite(exp)) {
    return null;
  }
  return {
    sub,
    roles: roles as Role[],
    email_verified,
    account_type: account_type as JwtClaims['account_type'],
    seller_kyc_status: seller_kyc_status as JwtClaims['seller_kyc_status'],
    seller_suspension_status: seller_suspension_status as JwtClaims['seller_suspension_status'],
    iat,
    exp,
  };
}
