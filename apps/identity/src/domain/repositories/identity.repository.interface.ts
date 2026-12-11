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

export interface IIdentityRepository {
  findUserByEmail(email: string): Promise<UserRecord | null>;
  findUserById(userId: string): Promise<UserRecord | null>;
  /** Non-locking, read-only: the user a session row belongs to, whatever its state. */
  findSessionOwner(tokenHash: string): Promise<string | null>;
  createSession(session: NewSession): Promise<void>;
  /**
   * Under the per-user lock: locks the presented row, classifies it and either rotates it or revokes the family, in one
   * transaction that holds exactly one pooled connection and calls nothing else.
   */
  rotateSession(input: RotationInput): Promise<RotationOutcome>;
  /** Soft-revokes the session with this hash if it is still active; returns the rows changed. */
  revokeSessionByHash(tokenHash: string, now: Date): Promise<number>;
  /** Under the per-user lock: soft-revokes every active session of the user; returns the count. */
  revokeAllSessions(userId: string, now: Date): Promise<number>;
}

export const IDENTITY_REPOSITORY = Symbol('IDENTITY_REPOSITORY');
