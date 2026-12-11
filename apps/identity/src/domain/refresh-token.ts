import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Opaque, 32 random bytes as 64 hex characters (auth-jwt-design 1.2). Never a JWT. */
export const REFRESH_TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export function generateRefreshToken(): string {
  return randomBytes(32).toString('hex');
}

/** SHA-256 hex: the only form that is stored (identity.refresh_session.token_hash). */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** True only for a token this server could have issued; anything else never reaches the database. */
export const isWellFormedRefreshToken = (token: string): boolean => REFRESH_TOKEN_PATTERN.test(token);

/** Constant-time comparison of two hex digests. A length mismatch is false without a comparison. */
export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export type SessionState = 'ACTIVE' | 'REUSED' | 'EXPIRED';

/**
 * Classifies a presented session row (auth-jwt-design 1.4). A revoked row is REUSED whatever its expiry: expiry does not
 * make a replayed token benign, so the revoked check comes first.
 */
export function classifySession(session: { revokedAt: Date | null; expiresAt: Date }, now: Date): SessionState {
  if (session.revokedAt !== null) {
    return 'REUSED';
  }
  return session.expiresAt.getTime() <= now.getTime() ? 'EXPIRED' : 'ACTIVE';
}
