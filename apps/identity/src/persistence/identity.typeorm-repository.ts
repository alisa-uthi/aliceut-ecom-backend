import { randomUUID } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { OUTBOX_SERVICE, type IOutboxService } from '@lib/platform';

import { lockUser as lockUserShared } from './user-lock';
import { buildPasswordChangedEvent, buildPasswordResetRequestedEvent } from '../domain/password-event';
import type { ResetPortal } from '../domain/password-event';
import { canEnterPortal } from '../domain/portal';
import { classifySession, hashesEqual } from '../domain/refresh-token';
import type {
  ChangePasswordInput,
  ChangePasswordOutcome,
  ForgotPasswordInput,
  ForgotPasswordOutcome,
  IIdentityRepository,
  NewBuyer,
  NewSession,
  OAuthProfileInput,
  OAuthResolution,
  RegisterOutcome,
  ResendInput,
  ResetPasswordInput,
  ResetPasswordOutcome,
  ResendOutcome,
  RotationInput,
  RotationOutcome,
  UserRecord,
  VerifyOutcome,
} from '../domain/repositories/identity.repository.interface';
import { isActive } from '../domain/user-status';
import { buildVerificationEvent, verificationPortal } from '../domain/verification-event';

interface UserRow {
  id: string;
  email: string;
  full_name: string;
  roles: string[];
  email_verified: boolean;
  account_type: string;
  password_hash: string | null;
  status: string;
}

const USER_COLUMNS = 'id, email, full_name, roles, email_verified, account_type, password_hash, status';

const toUser = (r: UserRow): UserRecord => ({
  id: r.id,
  email: r.email,
  fullName: r.full_name,
  roles: r.roles,
  emailVerified: r.email_verified,
  accountType: r.account_type,
  passwordHash: r.password_hash,
  status: r.status,
});

/** `UPDATE` yields [rows, count] on TypeORM's postgres driver; normalise to a count. */
function changedRows(result: unknown): number {
  if (Array.isArray(result) && result.length === 2 && typeof result[1] === 'number') {
    return result[1];
  }
  return Array.isArray(result) ? result.length : 0;
}

/** `UPDATE`/`DELETE ... RETURNING` yields `[rows, count]` on TypeORM's postgres driver, `INSERT/SELECT` yields the rows: normalise to rows. */
function returnedRows<T>(result: unknown): T[] {
  if (Array.isArray(result) && result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0] as T[];
  }
  return Array.isArray(result) ? (result as T[]) : [];
}

/** Postgres 23505: a concurrent writer took the unique value first. */
const isUniqueViolation = (error: unknown): boolean => {
  const e = error as { code?: unknown; driverError?: { code?: unknown } } | null;
  return e?.code === '23505' || e?.driverError?.code === '23505';
};

const sameRoles = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join(',') === [...b].sort().join(',');

/**
 * Explicit SQL on the identity schema only (CLAUDE.md: one schema per domain). Every value is a bound parameter. Session
 * rows are only ever inserted and soft-revoked, never deleted (auth-jwt-design 1.2): retention is what makes reuse
 * detectable.
 *
 * Per-user serialisation: every path that changes a user's session set (rotate, revoke all) first takes the transaction
 * advisory lock `pg_advisory_xact_lock(hashtext(user_id))`, then row locks, always in that order. A logout-all therefore
 * cannot miss a session a concurrent rotation is inserting: it waits for the rotation to commit and then revokes the new
 * row as well, or it commits first and the rotation then finds its presented row revoked (reuse). A hashtext collision
 * between two users only makes them wait for each other, never a wrong result.
 *
 * Pool discipline: a transaction here holds ONE pooled connection and runs only queries on it. Nothing inside it calls
 * out to another service, port or the pool, so N concurrent refreshes need N connections at most and cannot deadlock a
 * small pool by each waiting for a second connection.
 */
@Injectable()
export class IdentityTypeOrmRepository implements IIdentityRepository {
  constructor(
    private readonly dataSource: DataSource,
    @Inject(OUTBOX_SERVICE) private readonly outbox: IOutboxService,
  ) {}

  async findUserByEmail(email: string): Promise<UserRecord | null> {
    // ux_user_email_lower is on LOWER(email), so this predicate is index-backed.
    const rows = await this.dataSource.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE LOWER(email) = LOWER($1)`, [email]);
    const row = rows[0];
    return row === undefined ? null : toUser(row);
  }

  async findUserById(userId: string): Promise<UserRecord | null> {
    const rows = await this.dataSource.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE id = $1`, [userId]);
    const row = rows[0];
    return row === undefined ? null : toUser(row);
  }

  async findSessionOwner(tokenHash: string): Promise<string | null> {
    const rows = await this.dataSource.query<Array<{ user_id: string }>>('SELECT user_id FROM identity.refresh_session WHERE token_hash = $1', [tokenHash]);
    return rows[0]?.user_id ?? null;
  }

  /**
   * ONE autocommit statement. The user row is read FOR SHARE inside the INSERT ... SELECT, so a concurrent reset or change (which
   * holds that row FOR UPDATE until it commits) makes this statement wait and then re-evaluate its predicate against the new row:
   * the session is written only while the account is ACTIVE and, for a local login, still holds exactly the hash the caller
   * verified (`expectedPasswordHash`). That predicate is specific to the password login; the OAuth code exchange passes none, and
   * gets the ACTIVE re-check only. No row inserted: false, nothing written.
   */
  async createSession(s: NewSession): Promise<boolean> {
    const rows = await this.dataSource.query<Array<{ id: string }>>(
      `INSERT INTO identity.refresh_session (user_id, token_hash, expires_at, device_metadata, created_at, updated_at)
       SELECT id, $2, $3, $4::jsonb, $5, $5 FROM identity."user"
        WHERE id = $1 AND status = 'ACTIVE' AND ($6::text IS NULL OR password_hash = $6::text)
          FOR SHARE
       RETURNING id`,
      [s.userId, s.tokenHash, s.expiresAt, s.deviceMetadata === null ? null : JSON.stringify(s.deviceMetadata), s.now, s.expectedPasswordHash ?? null],
    );
    return rows.length > 0;
  }

  async hasActiveSession(userId: string, tokenHash: string, now: Date): Promise<boolean> {
    const rows = await this.dataSource.query<unknown[]>('SELECT 1 FROM identity.refresh_session WHERE user_id = $1 AND token_hash = $2 AND revoked_at IS NULL AND expires_at > $3', [userId, tokenHash, now]);
    return rows.length > 0;
  }

  private async insertSession(manager: EntityManager, s: NewSession): Promise<string> {
    const rows = await manager.query<Array<{ id: string }>>(
      `INSERT INTO identity.refresh_session (user_id, token_hash, expires_at, device_metadata, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $5) RETURNING id`,
      [s.userId, s.tokenHash, s.expiresAt, s.deviceMetadata === null ? null : JSON.stringify(s.deviceMetadata), s.now],
    );
    const id = rows[0]?.id;
    if (id === undefined) {
      throw new Error('refresh_session insert returned no id');
    }
    return id;
  }

  private async lockUser(manager: EntityManager, userId: string): Promise<void> {
    await lockUserShared(manager, userId);
  }

  private async revokeFamily(manager: EntityManager, userId: string, now: Date): Promise<number> {
    return changedRows(
      await manager.query('UPDATE identity.refresh_session SET revoked_at = $2, updated_at = $2 WHERE user_id = $1 AND revoked_at IS NULL', [userId, now]),
    );
  }

  async rotateSession(input: RotationInput): Promise<RotationOutcome> {
    return this.dataSource.transaction(async (manager): Promise<RotationOutcome> => {
      await this.lockUser(manager, input.expectedUserId);
      // FOR UPDATE serialises two concurrent presentations of one token: the second waits, then sees it revoked (reuse).
      const found = await manager.query<Array<{ id: string; user_id: string; token_hash: string; expires_at: Date; revoked_at: Date | null }>>(
        'SELECT id, user_id, token_hash, expires_at, revoked_at FROM identity.refresh_session WHERE token_hash = $1 FOR UPDATE',
        [input.presentedHash],
      );
      const session = found[0];
      if (session === undefined || !hashesEqual(session.token_hash, input.presentedHash)) {
        return { kind: 'NOT_FOUND' };
      }
      if (session.user_id !== input.expectedUserId) {
        // The row now belongs to someone else than the pre-read said: refuse, change nothing.
        return { kind: 'NOT_FOUND' };
      }
      const state = classifySession({ revokedAt: session.revoked_at, expiresAt: session.expires_at }, input.now);
      if (state === 'REUSED') {
        await this.revokeFamily(manager, session.user_id, input.now);
        return { kind: 'REUSED', userId: session.user_id };
      }
      if (state === 'EXPIRED') {
        return { kind: 'EXPIRED' };
      }
      const users = await manager.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE id = $1`, [session.user_id]);
      const row = users[0];
      if (row === undefined || !isActive(row.status)) {
        // A suspended or banned account holds no session, whatever its refresh token says.
        await this.revokeFamily(manager, session.user_id, input.now);
        return { kind: 'USER_INACTIVE', userId: session.user_id };
      }
      const user = toUser(row);
      if (!sameRoles(user.roles, input.expectedRoles)) {
        // The seller standing was loaded for other roles; do not mint a token from it. Nothing was changed.
        return { kind: 'STALE' };
      }
      const newId = await this.insertSession(manager, {
        userId: user.id,
        tokenHash: input.newHash,
        expiresAt: input.newExpiresAt,
        deviceMetadata: input.deviceMetadata,
        now: input.now,
      });
      await manager.query('UPDATE identity.refresh_session SET revoked_at = $2, replaced_by_id = $3, updated_at = $2 WHERE id = $1', [session.id, input.now, newId]);
      return { kind: 'ROTATED', user };
    });
  }

  /** Same lock order as every other session writer (user lock, then rows), so it cannot interleave with a bulk revoke in change or reset. */
  async revokeSessionByHash(tokenHash: string, now: Date): Promise<number> {
    const owner = await this.findSessionOwner(tokenHash);
    if (owner === null) {
      return 0;
    }
    return this.dataSource.transaction(async (manager) => {
      await this.lockUser(manager, owner);
      return changedRows(
        await manager.query('UPDATE identity.refresh_session SET revoked_at = $2, updated_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash, now]),
      );
    });
  }

  async revokeAllSessions(userId: string, now: Date): Promise<number> {
    return this.dataSource.transaction(async (manager) => {
      await this.lockUser(manager, userId);
      return this.revokeFamily(manager, userId, now);
    });
  }

  /** Serialises everything that decides who owns an email address: register, OAuth first login and takeover. Always taken BEFORE a user lock. */
  private async lockEmail(manager: EntityManager, email: string): Promise<void> {
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`identity-email:${email.toLowerCase()}`]);
  }

  /**
   * Lock order, everywhere: email lock (if any) -> per-user advisory lock -> row locks. verify-email and resend take only the
   * user lock, so no path ever takes the email lock while holding a user lock and the order cannot cycle.
   */
  async registerBuyer(input: NewBuyer): Promise<RegisterOutcome> {
    try {
      return await this.dataSource.transaction(async (manager): Promise<RegisterOutcome> => {
        await this.lockEmail(manager, input.email);
        const found = await manager.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE LOWER(email) = LOWER($1)`, [input.email]);
        const existing = found[0];
        if (existing === undefined) {
          await manager.query(
            `INSERT INTO identity."user" (id, email, full_name, roles, email_verified, account_type, password_hash, status, created_at, updated_at)
             VALUES ($1, $2, $3, ARRAY['BUYER'], false, $4, $5, 'ACTIVE', $6, $6)`,
            [input.id, input.email, input.fullName, input.accountType, input.passwordHash, input.now],
          );
        } else {
          if (existing.id !== input.id) {
            // The account appeared (or changed owner id) after the service's pre-read: it must re-read and decide again.
            return { kind: 'RETRY' };
          }
          await this.lockUser(manager, existing.id);
          const locked = (await manager.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE id = $1 FOR UPDATE`, [existing.id]))[0];
          const links = await manager.query<unknown[]>('SELECT 1 FROM identity.oauth_identity WHERE user_id = $1 LIMIT 1', [existing.id]);
          if (locked === undefined) {
            return { kind: 'RETRY' };
          }
          // Only a never-verified, active, buyer-only, password-only account is replaceable. A verified, OAuth-linked or non-buyer
          // account holds the address for good.
          const replaceable = !locked.email_verified && isActive(locked.status) && locked.password_hash !== null && sameRoles(locked.roles, ['BUYER']) && links.length === 0;
          if (!replaceable) {
            return { kind: 'CONFLICT' };
          }
          await manager.query('UPDATE identity."user" SET password_hash = $2, full_name = $3, account_type = $4, updated_at = $5 WHERE id = $1', [
            existing.id,
            input.passwordHash,
            input.fullName,
            input.accountType,
            input.now,
          ]);
          await manager.query('DELETE FROM identity.email_verification_token WHERE user_id = $1', [existing.id]);
          await manager.query('DELETE FROM identity.password_reset_token WHERE user_id = $1', [existing.id]);
          await this.revokeFamily(manager, existing.id, input.now);
        }
        await manager.query('INSERT INTO identity.email_verification_token (user_id, token_hash, expires_at, created_at) VALUES ($1, $2, $3, $4)', [
          input.id,
          input.verificationTokenHash,
          input.verificationExpiresAt,
          input.now,
        ]);
        await this.insertSession(manager, { ...input.session, userId: input.id });
        await this.outbox.append(input.event, manager);
        return existing === undefined ? { kind: 'CREATED' } : { kind: 'REPLACED' };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return { kind: 'RETRY' };
      }
      throw error;
    }
  }

  async verifyEmail(tokenHash: string, now: Date): Promise<VerifyOutcome> {
    return this.dataSource.transaction(async (manager): Promise<VerifyOutcome> => {
      // Same order as resend and takeover: find the owner, take the per-user lock, THEN touch the token and the user row.
      const owner = (await manager.query<Array<{ user_id: string }>>('SELECT user_id FROM identity.email_verification_token WHERE token_hash = $1 AND expires_at > $2', [tokenHash, now]))[0];
      if (owner === undefined) {
        return { kind: 'INVALID' };
      }
      await this.lockUser(manager, owner.user_id);
      // DELETE ... RETURNING consumes the token atomically: of two concurrent presentations only one gets a row.
      // `used_at IS NULL` is dead today (a spent token is deleted, never marked) and kept as a guard against a row marked by other tooling.
      const consumed = returnedRows<{ user_id: string }>(
        await manager.query('DELETE FROM identity.email_verification_token WHERE token_hash = $1 AND expires_at > $2 RETURNING user_id', [tokenHash, now]),
      );
      const userId = consumed[0]?.user_id;
      if (userId === undefined) {
        return { kind: 'INVALID' };
      }
      const updated = returnedRows<{ id: string }>(
        await manager.query('UPDATE identity."user" SET email_verified = true, updated_at = $2 WHERE id = $1 AND email_verified = false RETURNING id', [userId, now]),
      );
      return updated.length === 0 ? { kind: 'ALREADY_VERIFIED' } : { kind: 'VERIFIED', userId };
    });
  }

  async resendVerification(input: ResendInput): Promise<ResendOutcome> {
    return this.dataSource.transaction(async (manager): Promise<ResendOutcome> => {
      await this.lockUser(manager, input.userId);
      const rows = await manager.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE id = $1 FOR UPDATE`, [input.userId]);
      const row = rows[0];
      if (row === undefined) {
        return { kind: 'NOT_FOUND' };
      }
      if (!isActive(row.status)) {
        return { kind: 'INACTIVE' };
      }
      if (row.email_verified) {
        return { kind: 'ALREADY_VERIFIED' };
      }
      const portal = verificationPortal(row.roles);
      if (portal === null) {
        return { kind: 'NO_PORTAL' };
      }
      // One active token per user: the previous one stops working in this same transaction.
      await manager.query('DELETE FROM identity.email_verification_token WHERE user_id = $1', [input.userId]);
      await manager.query('INSERT INTO identity.email_verification_token (user_id, token_hash, expires_at, created_at) VALUES ($1, $2, $3, $4)', [
        input.userId,
        input.tokenHash,
        input.expiresAt,
        input.now,
      ]);
      await this.outbox.append(
        buildVerificationEvent({ userId: row.id, email: row.email, fullName: row.full_name, rawToken: input.rawToken, expiresAt: input.expiresAt, portal, occurredAt: input.now }),
        manager,
      );
      return { kind: 'QUEUED' };
    });
  }

  /** A unique violation here means a concurrent writer won the race for the same email or link: one retry re-reads and decides again. */
  async resolveOAuthAccount(profile: OAuthProfileInput, now: Date): Promise<OAuthResolution> {
    try {
      return await this.resolveOnce(profile, now);
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      return this.resolveOnce(profile, now);
    }
  }

  private async resolveOnce(profile: OAuthProfileInput, now: Date): Promise<OAuthResolution> {
    return this.dataSource.transaction(async (manager): Promise<OAuthResolution> => {
      await this.lockEmail(manager, profile.email);
      const linked = await manager.query<UserRow[]>(
        `SELECT u.id, u.email, u.full_name, u.roles, u.email_verified, u.account_type, u.password_hash, u.status
           FROM identity.oauth_identity o JOIN identity."user" u ON u.id = o.user_id
          WHERE o.provider = $1 AND o.provider_subject = $2`,
        [profile.provider, profile.subject],
      );
      const existingLink = linked[0];
      if (existingLink !== undefined) {
        if (!isActive(existingLink.status)) {
          return { kind: 'INACTIVE' };
        }
        return existingLink.roles.includes('BUYER') ? { kind: 'OK', userId: existingLink.id, created: false, takeover: false } : { kind: 'UNLINKABLE' };
      }

      const verifiedEmail = profile.emailAssertedVerified ? profile.email : null;
      const found = (await manager.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE LOWER(email) = LOWER($1)`, [profile.email]))[0];
      if (found === undefined) {
        // Google asserted the address: pre-verified. Facebook did not: the account starts unverified and gets the same verification
        // email as a local registration, in this same transaction.
        const created = await manager.query<Array<{ id: string }>>(
          `INSERT INTO identity."user" (email, full_name, roles, email_verified, account_type, password_hash, status, created_at, updated_at)
           VALUES ($1, $2, ARRAY['BUYER'], $3, 'B2C', NULL, 'ACTIVE', $4, $4) RETURNING id`,
          [profile.email, profile.name, profile.emailAssertedVerified, now],
        );
        const userId = created[0]?.id;
        if (userId === undefined) {
          throw new Error('user insert returned no id');
        }
        await this.insertIdentity(manager, userId, profile, verifiedEmail, now);
        if (!profile.emailAssertedVerified) {
          await manager.query('INSERT INTO identity.email_verification_token (user_id, token_hash, expires_at, created_at) VALUES ($1, $2, $3, $4)', [
            userId,
            profile.verification.tokenHash,
            profile.verification.expiresAt,
            now,
          ]);
          await this.outbox.append(
            buildVerificationEvent({ userId, email: profile.email, fullName: profile.name, rawToken: profile.verification.rawToken, expiresAt: profile.verification.expiresAt, portal: 'BUYER', occurredAt: now }),
            manager,
          );
        }
        return { kind: 'OK', userId, created: true, takeover: false };
      }

      // Per-user lock BEFORE the row lock and before any session revocation (same order as verify and resend).
      await this.lockUser(manager, found.id);
      const owner = (await manager.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE id = $1 FOR UPDATE`, [found.id]))[0];
      if (owner === undefined || !isActive(owner.status)) {
        return { kind: 'INACTIVE' };
      }
      // Linking to an existing account needs the provider to vouch for the address AND a buyer account whose other links
      // are of the same standing (a link made on an unasserted address must not become a back door into a later link).
      const unasserted = await manager.query<unknown[]>('SELECT 1 FROM identity.oauth_identity WHERE user_id = $1 AND verified_email IS NULL LIMIT 1', [owner.id]);
      if (!profile.emailAssertedVerified || !owner.roles.includes('BUYER') || unasserted.length > 0) {
        return { kind: 'UNLINKABLE' };
      }
      await this.insertIdentity(manager, owner.id, profile, verifiedEmail, now);
      if (owner.email_verified) {
        return { kind: 'OK', userId: owner.id, created: false, takeover: false };
      }
      // Pre-hijack defence: the local account was never proven to belong to whoever typed the address at registration, so
      // whoever knows its password must not keep access once the real owner proves the address through the provider.
      // A BUYER+SELLER account also loses its password here (the seller must set one again).
      await manager.query('UPDATE identity."user" SET email_verified = true, password_hash = NULL, updated_at = $2 WHERE id = $1', [owner.id, now]);
      await manager.query('DELETE FROM identity.email_verification_token WHERE user_id = $1', [owner.id]);
      await manager.query('DELETE FROM identity.password_reset_token WHERE user_id = $1', [owner.id]);
      await this.revokeFamily(manager, owner.id, now);
      return { kind: 'OK', userId: owner.id, created: false, takeover: true };
    });
  }

  /**
   * Same shape for every outcome: one transaction, a user lookup by email, the per-user lock, a one-row read, a delete. An
   * unknown email runs the same statements against a random id, so the work does not separate "no account" from "queued"
   * (the service also pads the response to a floor). Only an ACTIVE account that holds the portal's role gets a token.
   */
  async requestPasswordReset(input: ForgotPasswordInput): Promise<ForgotPasswordOutcome> {
    return this.dataSource.transaction(async (manager): Promise<ForgotPasswordOutcome> => {
      const found = (await manager.query<Array<{ id: string }>>('SELECT id FROM identity."user" WHERE LOWER(email) = LOWER($1)', [input.email]))[0];
      const userId = found?.id ?? randomUUID();
      await this.lockUser(manager, userId);
      const row = (await manager.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE id = $1 FOR UPDATE`, [userId]))[0];
      // One active token per user and portal: the previous one stops working in this same transaction.
      await manager.query('DELETE FROM identity.password_reset_token WHERE user_id = $1 AND portal = $2', [userId, input.portal]);
      const eligible = row !== undefined && isActive(row.status) && canEnterPortal(row.roles, input.portal);
      // The same statement for every account: for an unknown or ineligible one the WHERE is false and nothing is inserted (and no
      // foreign key is touched), so the database does the same work whatever the address. Only the outbox append differs.
      await manager.query('INSERT INTO identity.password_reset_token (user_id, token_hash, portal, expires_at, created_at) SELECT $1::uuid, $2, $3, $4, $5 WHERE $6::boolean', [
        userId,
        input.tokenHash,
        input.portal,
        input.expiresAt,
        input.now,
        eligible,
      ]);
      if (row === undefined || !eligible) {
        return { kind: 'NOOP' };
      }
      await this.outbox.append(
        buildPasswordResetRequestedEvent({
          userId: row.id,
          email: row.email,
          fullName: row.full_name,
          rawToken: input.rawToken,
          portal: input.portal,
          hasLocalPassword: row.password_hash !== null,
          expiresAt: input.expiresAt,
          occurredAt: input.now,
        }),
        manager,
      );
      return { kind: 'QUEUED' };
    });
  }

  async findResetTokenOwner(tokenHash: string, portal: ResetPortal, now: Date): Promise<string | null> {
    const rows = await this.dataSource.query<Array<{ user_id: string }>>(
      'SELECT user_id FROM identity.password_reset_token WHERE token_hash = $1 AND portal = $2 AND expires_at > $3 AND used_at IS NULL',
      [tokenHash, portal, now],
    );
    return rows[0]?.user_id ?? null;
  }

  /** Lock order as everywhere: per-user lock first (the owner came from the non-locking pre-read), then the token and the rows. */
  async resetPassword(input: ResetPasswordInput): Promise<ResetPasswordOutcome> {
    return this.dataSource.transaction(async (manager): Promise<ResetPasswordOutcome> => {
      await this.lockUser(manager, input.expectedUserId);
      const user = (await manager.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE id = $1 FOR UPDATE`, [input.expectedUserId]))[0];
      if (user === undefined || !isActive(user.status) || !canEnterPortal(user.roles, input.portal)) {
        return { kind: 'INVALID' };
      }
      // DELETE ... RETURNING spends the token atomically; expiry, portal and owner are part of the predicate, so a token that
      // fails any of them is simply not found (one answer).
      const consumed = returnedRows<{ user_id: string }>(
        await manager.query(
          'DELETE FROM identity.password_reset_token WHERE token_hash = $1 AND portal = $2 AND user_id = $3 AND expires_at > $4 AND used_at IS NULL RETURNING user_id',
          [input.tokenHash, input.portal, input.expectedUserId, input.now],
        ),
      );
      if (consumed.length === 0) {
        return { kind: 'INVALID' };
      }
      const updated = returnedRows<{ email: string; full_name: string }>(
        await manager.query('UPDATE identity."user" SET password_hash = $2, email_verified = true, updated_at = $3 WHERE id = $1 RETURNING email, full_name', [user.id, input.passwordHash, input.now]),
      )[0];
      if (updated === undefined) {
        return { kind: 'INVALID' };
      }
      await manager.query('DELETE FROM identity.password_reset_token WHERE user_id = $1', [user.id]);
      // Pre-hijack residue: the link mailbox was just proven, so the account is verified, its pending verification token is moot, and any
      // provider link that asserted no verified address (Facebook) is cut: whoever created the account on that address cannot keep it.
      await manager.query('DELETE FROM identity.oauth_identity WHERE user_id = $1 AND verified_email IS NULL', [user.id]);
      await manager.query('DELETE FROM identity.email_verification_token WHERE user_id = $1', [user.id]);
      await this.revokeFamily(manager, user.id, input.now);
      await this.outbox.append(buildPasswordChangedEvent({ userId: user.id, email: updated.email, fullName: updated.full_name, method: 'PASSWORD_RESET_LINK', changedAt: input.now }), manager);
      return { kind: 'RESET', userId: user.id };
    });
  }

  async changePassword(input: ChangePasswordInput): Promise<ChangePasswordOutcome> {
    return this.dataSource.transaction(async (manager): Promise<ChangePasswordOutcome> => {
      await this.lockUser(manager, input.userId);
      const user = (await manager.query<UserRow[]>(`SELECT ${USER_COLUMNS} FROM identity."user" WHERE id = $1 FOR UPDATE`, [input.userId]))[0];
      if (user === undefined || !isActive(user.status)) {
        return { kind: 'INACTIVE' };
      }
      // Compare-and-set: the current password was verified outside the lock, so a reset or change that committed since makes it stale.
      if (user.password_hash !== input.expectedPasswordHash) {
        return { kind: 'STALE' };
      }
      const own = await manager.query<unknown[]>(
        'SELECT 1 FROM identity.refresh_session WHERE user_id = $1 AND token_hash = $2 AND revoked_at IS NULL AND expires_at > $3 FOR UPDATE',
        [input.userId, input.keepSessionHash, input.now],
      );
      if (own.length === 0) {
        return { kind: 'SESSION_INVALID' };
      }
      const updated = returnedRows<{ email: string; full_name: string }>(
        await manager.query('UPDATE identity."user" SET password_hash = $2, updated_at = $3 WHERE id = $1 RETURNING email, full_name', [user.id, input.passwordHash, input.now]),
      )[0];
      if (updated === undefined) {
        return { kind: 'INACTIVE' };
      }
      await manager.query(
        'UPDATE identity.refresh_session SET revoked_at = $3, updated_at = $3 WHERE user_id = $1 AND token_hash <> $2 AND revoked_at IS NULL',
        [user.id, input.keepSessionHash, input.now],
      );
      // A pending reset link was issued against the old password: it dies with it.
      await manager.query('DELETE FROM identity.password_reset_token WHERE user_id = $1', [user.id]);
      await this.outbox.append(buildPasswordChangedEvent({ userId: user.id, email: updated.email, fullName: updated.full_name, method: 'ACCOUNT_SETTING', changedAt: input.now }), manager);
      return { kind: 'CHANGED' };
    });
  }

  private async insertIdentity(manager: EntityManager, userId: string, profile: OAuthProfileInput, verifiedEmail: string | null, now: Date): Promise<void> {
    await manager.query(
      'INSERT INTO identity.oauth_identity (user_id, provider, provider_subject, verified_email, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
      [userId, profile.provider, profile.subject, verifiedEmail, now],
    );
  }
}
