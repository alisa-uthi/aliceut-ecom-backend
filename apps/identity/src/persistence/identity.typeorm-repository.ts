import { Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { classifySession, hashesEqual } from '../domain/refresh-token';
import type {
  IIdentityRepository,
  NewSession,
  RotationInput,
  RotationOutcome,
  UserRecord,
} from '../domain/repositories/identity.repository.interface';
import { isActive } from '../domain/user-status';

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
  constructor(private readonly dataSource: DataSource) {}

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

  async createSession(s: NewSession): Promise<void> {
    await this.insertSession(this.dataSource.manager, s);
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
    await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [userId]);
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

  async revokeSessionByHash(tokenHash: string, now: Date): Promise<number> {
    return changedRows(
      await this.dataSource.query('UPDATE identity.refresh_session SET revoked_at = $2, updated_at = $2 WHERE token_hash = $1 AND revoked_at IS NULL', [tokenHash, now]),
    );
  }

  async revokeAllSessions(userId: string, now: Date): Promise<number> {
    return this.dataSource.transaction(async (manager) => {
      await this.lockUser(manager, userId);
      return this.revokeFamily(manager, userId, now);
    });
  }
}
