import type { ResetPortal } from '../password-event';
import type { VerificationEvent } from '../verification-event';

export interface UserRecord {
  id: string;
  email: string;
  fullName: string;
  roles: string[];
  emailVerified: boolean;
  accountType: string;
  passwordHash: string | null;
  status: string;
}

export interface SellerStanding {
  kycStatus: string;
  suspensionStatus: string;
}

export interface NewSession {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  deviceMetadata: Record<string, string> | null;
  now: Date;
  /**
   * Set by the PASSWORD login only: the hash the caller just verified. The row is written only if the account still holds exactly
   * this hash. The OAuth code exchange has no password and omits it. In both cases the account must still be ACTIVE.
   */
  expectedPasswordHash?: string;
}

export interface RotationInput {
  presentedHash: string;
  /** The owner found by the non-locking pre-read; the locked session must still belong to this user. */
  expectedUserId: string;
  /** The roles the caller's seller-standing read was based on; a change before the lock makes the rotation STALE. */
  expectedRoles: readonly string[];
  newHash: string;
  newExpiresAt: Date;
  deviceMetadata: Record<string, string> | null;
  now: Date;
}

/**
 * What rotating a presented refresh token did. Family revocation already happened inside the repository for REUSED and
 * USER_INACTIVE. STALE means the account changed between the pre-read and the lock: nothing was changed, retry.
 */
export type RotationOutcome =
  | { kind: 'NOT_FOUND' }
  | { kind: 'REUSED'; userId: string }
  | { kind: 'EXPIRED' }
  | { kind: 'USER_INACTIVE'; userId: string }
  | { kind: 'STALE' }
  | { kind: 'ROTATED'; user: UserRecord };

export interface NewBuyer {
  /** The id to create, or the id of the unverified local account being replaced (the service read it before signing the token). */
  id: string;
  /** Already normalised (trimmed, lower case). */
  email: string;
  fullName: string;
  accountType: 'B2C' | 'B2B';
  passwordHash: string;
  verificationTokenHash: string;
  verificationExpiresAt: Date;
  session: Omit<NewSession, 'userId'>;
  event: VerificationEvent;
  now: Date;
}

/**
 * CREATED: a new account. REPLACED: an UNVERIFIED local account with the same email was overwritten (new password, name and
 * type; old token deleted; every old session revoked) because nobody proved they own that address. CONFLICT: a verified,
 * linked, suspended or non-buyer account holds the email. RETRY: the account changed between the pre-read and the lock.
 */
export type RegisterOutcome = { kind: 'CREATED' } | { kind: 'REPLACED' } | { kind: 'CONFLICT' } | { kind: 'RETRY' };

export interface ResendInput {
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  /** The raw token for the outbox payload; the repository builds the rest of the event from the locked user row. */
  rawToken: string;
  now: Date;
}

export type ResendOutcome = { kind: 'QUEUED' } | { kind: 'ALREADY_VERIFIED' } | { kind: 'NOT_FOUND' } | { kind: 'INACTIVE' } | { kind: 'NO_PORTAL' };

export type VerifyOutcome = { kind: 'VERIFIED'; userId: string } | { kind: 'ALREADY_VERIFIED' } | { kind: 'INVALID' };

export interface OAuthProfileInput {
  provider: 'GOOGLE' | 'FACEBOOK';
  subject: string;
  email: string;
  emailAssertedVerified: boolean;
  name: string;
  /** Used only when the sign-in creates an account the provider did not vouch for (Facebook): it gets the registration verification email. */
  verification: { tokenHash: string; rawToken: string; expiresAt: Date };
}

/**
 * What resolving a provider profile to an account did. UNLINKABLE: the email belongs to an account this provider may not be
 * linked to; nothing was changed. `takeover`: an unverified local account was claimed by its provider-verified owner (password
 * cleared, sessions revoked), so the caller must bump `auth:revoke_before`.
 */
export type OAuthResolution =
  | { kind: 'OK'; userId: string; created: boolean; takeover: boolean }
  | { kind: 'UNLINKABLE' }
  | { kind: 'INACTIVE' };

export interface ForgotPasswordInput {
  /** Already normalised (trimmed, lower case). */
  email: string;
  portal: ResetPortal;
  tokenHash: string;
  rawToken: string;
  expiresAt: Date;
  now: Date;
}

/** NOOP: no such account, no role for the portal, or an inactive account. The caller answers identically in both cases. */
export type ForgotPasswordOutcome = { kind: 'QUEUED' } | { kind: 'NOOP' };

export interface ResetPasswordInput {
  tokenHash: string;
  portal: ResetPortal;
  /** The owner the non-locking pre-read named; the consumed token must belong to the same user. */
  expectedUserId: string;
  passwordHash: string;
  now: Date;
}

/** INVALID: unknown, expired, spent or wrong-portal token, or an account that may no longer use it. One answer to the client. */
export type ResetPasswordOutcome = { kind: 'RESET'; userId: string } | { kind: 'INVALID' };

export interface ChangePasswordInput {
  userId: string;
  /** The hash the caller verified; the update applies only while the row still holds it (compare-and-set). */
  expectedPasswordHash: string;
  passwordHash: string;
  /** SHA-256 of the caller's refresh cookie: this session is kept, every other one is revoked. */
  keepSessionHash: string;
  now: Date;
}

/** STALE: the password changed between the verification and the lock. SESSION_INVALID: the cookie names no active session of this user. */
export type ChangePasswordOutcome = { kind: 'CHANGED' } | { kind: 'STALE' } | { kind: 'SESSION_INVALID' } | { kind: 'INACTIVE' };

export interface IIdentityRepository {
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(userId: string): Promise<UserRecord | null>;
  /** Non-locking, read-only: the user a session row belongs to, whatever its state. */
  findSessionOwner(tokenHash: string): Promise<string | null>;
  /** False only when `expectedPasswordHash` was given and no longer matches (or the account is no longer active): nothing was written. */
  createSession(session: NewSession): Promise<boolean>;
  /** Read-only: the session named by this hash exists, belongs to the user, is not revoked and is not expired. */
  hasActiveSession(userId: string, tokenHash: string, now: Date): Promise<boolean>;
  /**
   * Under the per-user lock: locks the presented row, classifies it and either rotates it or revokes the family, in one
   * transaction that holds exactly one pooled connection and calls nothing else.
   */
  rotateSession(input: RotationInput): Promise<RotationOutcome>;
  /** Soft-revokes the session with this hash if it is still active; returns the rows changed. */
  revokeSessionByHash(tokenHash: string, now: Date): Promise<number>;
  /** Under the per-user lock: soft-revokes every active session of the user; returns the count. */
  revokeAllSessions(userId: string, now: Date): Promise<number>;
  /**
   * One transaction: the BUYER user, its single verification token, its first session and the outbox row for
   * auth.email_verification_requested. Returns false when the email is already taken (the unique index decides, so two
   * racing registrations cannot both win). Nothing is written in that case.
   */
  registerBuyer(input: NewBuyer): Promise<RegisterOutcome>;
  /** Atomically consumes the token (single use) and marks the account verified. */
  verifyEmail(tokenHash: string, now: Date): Promise<VerifyOutcome>;
  /** One transaction: replace the user's token and write the outbox row; the event is built from the locked user row. */
  resendVerification(input: ResendInput): Promise<ResendOutcome>;
  /** One transaction: link-or-create per auth.md. Retried once internally on a unique-constraint race. */
  resolveOAuthAccount(profile: OAuthProfileInput, now: Date): Promise<OAuthResolution>;
  /**
   * One transaction, user lock first: replace the user's token for this portal and write auth.password_reset_requested. Does the
   * lookup inside, so every outcome is one round of the same shape.
   */
  requestPasswordReset(input: ForgotPasswordInput): Promise<ForgotPasswordOutcome>;
  /** Non-locking, read-only: the owner of an unexpired token minted for this portal. */
  findResetTokenOwner(tokenHash: string, portal: ResetPortal, now: Date): Promise<string | null>;
  /**
   * One transaction, user lock first: consume the token (DELETE ... RETURNING, expiry and portal in the predicate), write the
   * hash, delete the user's other reset tokens, revoke every refresh session and append auth.password_changed.
   */
  resetPassword(input: ResetPasswordInput): Promise<ResetPasswordOutcome>;
  /** One transaction, user lock first: compare-and-set the hash, revoke every session but the caller's, append auth.password_changed. */
  changePassword(input: ChangePasswordInput): Promise<ChangePasswordOutcome>;
}

export const IDENTITY_REPOSITORY = Symbol('IDENTITY_REPOSITORY');
