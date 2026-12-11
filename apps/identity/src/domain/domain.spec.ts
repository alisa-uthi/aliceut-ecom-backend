import { buildAccessClaims } from './access-claims';
import { canEnterPortal } from './portal';
import { classifySession, generateRefreshToken, hashesEqual, hashRefreshToken, isWellFormedRefreshToken } from './refresh-token';
import { isActive } from './user-status';

describe('canEnterPortal', () => {
  it('should accept a portal whose role the account holds', () => {
    expect(canEnterPortal(['BUYER'], 'BUYER')).toBe(true);
    expect(canEnterPortal(['BUYER', 'SELLER'], 'SELLER')).toBe(true);
    expect(canEnterPortal(['BUYER', 'SELLER'], 'BUYER')).toBe(true);
    expect(canEnterPortal(['ADMIN'], 'ADMIN')).toBe(true);
  });

  it('should refuse every portal whose role is not held', () => {
    expect(canEnterPortal(['BUYER'], 'SELLER')).toBe(false);
    expect(canEnterPortal(['BUYER'], 'ADMIN')).toBe(false);
    expect(canEnterPortal(['SELLER'], 'BUYER')).toBe(false);
    expect(canEnterPortal(['ADMIN'], 'BUYER')).toBe(false);
  });
});

describe('isActive', () => {
  it('should accept only ACTIVE', () => {
    expect(isActive('ACTIVE')).toBe(true);
    expect(isActive('SUSPENDED')).toBe(false);
    expect(isActive('BANNED')).toBe(false);
    expect(isActive('active')).toBe(false);
  });
});

describe('refresh token', () => {
  it('should generate 64 hex characters, never repeating', () => {
    const a = generateRefreshToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(isWellFormedRefreshToken(a)).toBe(true);
    expect(generateRefreshToken()).not.toBe(a);
  });

  it('should hash with SHA-256 hex and never return the token', () => {
    const hash = hashRefreshToken('a'.repeat(64));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe('a'.repeat(64));
    expect(hashRefreshToken('a'.repeat(64))).toBe(hash);
  });

  it('should reject a malformed token before it can reach the database', () => {
    for (const bad of ['', 'abc', 'g'.repeat(64), 'A'.repeat(64), 'a'.repeat(65), `${'a'.repeat(63)}'`]) {
      expect(isWellFormedRefreshToken(bad)).toBe(false);
    }
  });

  it('should compare digests exactly, and false on different lengths', () => {
    expect(hashesEqual('abc', 'abc')).toBe(true);
    expect(hashesEqual('abc', 'abd')).toBe(false);
    expect(hashesEqual('abc', 'abcd')).toBe(false);
  });
});

describe('classifySession', () => {
  const now = new Date('2026-01-10T00:00:00Z');
  const future = new Date('2026-01-17T00:00:00Z');
  const past = new Date('2026-01-09T00:00:00Z');

  it('should call an unrevoked, unexpired session ACTIVE', () => {
    expect(classifySession({ revokedAt: null, expiresAt: future }, now)).toBe('ACTIVE');
  });

  it('should call an unrevoked session at or past its expiry EXPIRED', () => {
    expect(classifySession({ revokedAt: null, expiresAt: past }, now)).toBe('EXPIRED');
    expect(classifySession({ revokedAt: null, expiresAt: now }, now)).toBe('EXPIRED');
  });

  it('should call any revoked session REUSED, even an expired one', () => {
    expect(classifySession({ revokedAt: past, expiresAt: future }, now)).toBe('REUSED');
    expect(classifySession({ revokedAt: past, expiresAt: past }, now)).toBe('REUSED');
  });
});

describe('buildAccessClaims', () => {
  const buyer = { id: 'u1', roles: ['BUYER'], emailVerified: true, accountType: 'B2B' };

  it('should give a buyer its account type and null seller claims', () => {
    expect(buildAccessClaims(buyer, null)).toEqual({
      sub: 'u1',
      roles: ['BUYER'],
      email_verified: true,
      account_type: 'B2B',
      seller_kyc_status: null,
      seller_suspension_status: null,
    });
  });

  it('should give a seller-only account a null account_type and its seller standing', () => {
    const claims = buildAccessClaims({ ...buyer, roles: ['SELLER'] }, { kycStatus: 'APPROVED', suspensionStatus: 'ACTIVE' });
    expect(claims).toMatchObject({ roles: ['SELLER'], account_type: null, seller_kyc_status: 'APPROVED', seller_suspension_status: 'ACTIVE' });
  });

  it('should carry both roles for a buyer-seller, in a stable order', () => {
    const claims = buildAccessClaims({ ...buyer, roles: ['SELLER', 'BUYER'], accountType: 'B2C' }, { kycStatus: 'PENDING_KYC', suspensionStatus: 'SUSPENDED' });
    expect(claims.roles).toEqual(['BUYER', 'SELLER']);
    expect(claims).toMatchObject({ account_type: 'B2C', seller_kyc_status: 'PENDING_KYC', seller_suspension_status: 'SUSPENDED' });
  });

  it('should ignore seller standing for an account without the SELLER role', () => {
    expect(buildAccessClaims(buyer, { kycStatus: 'APPROVED', suspensionStatus: 'ACTIVE' })).toMatchObject({ seller_kyc_status: null, seller_suspension_status: null });
  });

  it('should degrade an unknown seller status to the restrictive reading, and drop unknown roles', () => {
    const claims = buildAccessClaims({ ...buyer, roles: ['SELLER', 'ROOT'] }, { kycStatus: 'WHATEVER', suspensionStatus: 'WHATEVER' });
    expect(claims.roles).toEqual(['SELLER']);
    expect(claims).toMatchObject({ seller_kyc_status: null, seller_suspension_status: 'SUSPENDED' });
  });

  it('should give an admin no account type and no seller claims', () => {
    expect(buildAccessClaims({ ...buyer, roles: ['ADMIN'] }, null)).toMatchObject({ roles: ['ADMIN'], account_type: null, seller_kyc_status: null });
  });
});
