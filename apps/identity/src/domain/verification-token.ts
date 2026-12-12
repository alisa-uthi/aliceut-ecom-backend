import { generateRefreshToken, hashRefreshToken, isWellFormedRefreshToken } from './refresh-token';

/** auth-jwt-design 8: 24 hours, single use. */
export const VERIFICATION_TOKEN_TTL_SECONDS = 24 * 60 * 60;

export interface IssuedVerificationToken {
  /** Travels only in the outbox payload (the notification consumer builds the link from it). Never logged. */
  token: string;
  /** SHA-256 hex: the only form stored in identity.email_verification_token. */
  hash: string;
  expiresAt: Date;
}

/** 256 bits from the CSPRNG, same shape as the refresh token (64 hex characters). */
export function issueVerificationToken(now: Date, ttlSeconds: number = VERIFICATION_TOKEN_TTL_SECONDS): IssuedVerificationToken {
  const token = generateRefreshToken();
  return { token, hash: hashRefreshToken(token), expiresAt: new Date(now.getTime() + ttlSeconds * 1000) };
}

export const hashVerificationToken = hashRefreshToken;
/** True only for a token this server could have issued; anything else never reaches the database. */
export const isWellFormedVerificationToken = isWellFormedRefreshToken;
