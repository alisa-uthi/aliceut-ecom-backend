import type { DataSource } from 'typeorm';

import { IdentityTypeOrmRepository } from './identity.typeorm-repository';
import type { RotationInput } from '../domain/repositories/identity.repository.interface';

const NOW = new Date('2026-01-10T00:00:00Z');
const HASH = 'a'.repeat(64);
const userRow = { id: 'u1', email: 'a@b.c', full_name: 'A', roles: ['BUYER'], email_verified: true, account_type: 'B2C', password_hash: 'h', status: 'ACTIVE' };
const input = (over: Partial<RotationInput> = {}): RotationInput => ({
  presentedHash: HASH,
  newHash: 'n'.repeat(64),
  newExpiresAt: new Date('2026-01-17T00:00:00Z'),
  deviceMetadata: null,
  now: NOW,
  expectedUserId: 'u1',
  expectedRoles: ['BUYER'],
  ...over,
});

/** A DataSource whose transaction hands the same scripted `query` to the callback. */
function build(script: Array<unknown>): { repo: IdentityTypeOrmRepository; query: jest.Mock; outbox: { append: jest.Mock } } {
  const query = jest.fn().mockImplementation(() => Promise.resolve(script.shift()));
  const manager = { query };
  const dataSource = { query, manager, transaction: (cb: (m: unknown) => Promise<unknown>) => cb(manager) } as unknown as DataSource;
  const outbox = { append: jest.fn().mockResolvedValue(undefined) };
  return { repo: new IdentityTypeOrmRepository(dataSource, outbox), query, outbox };
}

const session = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 's1',
  user_id: 'u1',
  token_hash: HASH,
  expires_at: new Date('2026-01-17T00:00:00Z'),
  revoked_at: null,
  ...over,
});

describe('IdentityTypeOrmRepository', () => {
  it('should look a user up case-insensitively with a bound parameter and map the columns', async () => {
    const { repo, query } = build([[userRow]]);

    await expect(repo.findUserByEmail('A@B.c')).resolves.toEqual({
      id: 'u1', email: 'a@b.c', fullName: 'A', roles: ['BUYER'], emailVerified: true, accountType: 'B2C', passwordHash: 'h', status: 'ACTIVE',
    });
    expect(String(query.mock.calls[0]?.[0])).toContain('LOWER(email) = LOWER($1)');
    expect(query.mock.calls[0]?.[1]).toEqual(['A@B.c']);
  });

  it('should return null for an unknown email', async () => {
    await expect(build([[]]).repo.findUserByEmail('x@y.z')).resolves.toBeNull();
  });

  it('should insert a session with the hash and JSON device metadata, never the raw token', async () => {
    const { repo, query } = build([[{ id: 's1' }]]);

    await expect(repo.createSession({ userId: 'u1', tokenHash: HASH, expiresAt: NOW, deviceMetadata: { userAgent: 'ua', ip: '1.1.1.1' }, now: NOW })).resolves.toBe(true);

    expect(query.mock.calls[0]?.[1]).toEqual(['u1', HASH, NOW, JSON.stringify({ userAgent: 'ua', ip: '1.1.1.1' }), NOW, null]);
    const statement = String(query.mock.calls[0]?.[0]);
    expect(statement).toContain("status = 'ACTIVE'");
    expect(statement).toContain('FOR SHARE');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('should write no session (false) when the account is not ACTIVE or no longer holds the verified hash', async () => {
    await expect(build([[]]).repo.createSession({ userId: 'u1', tokenHash: HASH, expiresAt: NOW, deviceMetadata: null, now: NOW })).resolves.toBe(false);
  });

  it('should add the password predicate only for a password login', async () => {
    const { repo, query } = build([[{ id: 's1' }]]);

    await repo.createSession({ userId: 'u1', tokenHash: HASH, expiresAt: NOW, deviceMetadata: null, now: NOW, expectedPasswordHash: 'verified' });

    expect(query.mock.calls[0]?.[1]?.[5]).toBe('verified');
  });

  it('should look a session up read-only by user, hash, not revoked and not expired', async () => {
    const { repo, query } = build([[{ '?column?': 1 }], []]);

    await expect(repo.hasActiveSession('u1', HASH, NOW)).resolves.toBe(true);
    await expect(repo.hasActiveSession('u1', HASH, NOW)).resolves.toBe(false);
    expect(String(query.mock.calls[0]?.[0])).toContain('revoked_at IS NULL AND expires_at > $3');
  });

  describe('rotateSession', () => {
    it('should take the per-user advisory lock first, then the row FOR UPDATE, and report NOT_FOUND for an unknown hash', async () => {
      const { repo, query } = build([[], []]);

      await expect(repo.rotateSession(input())).resolves.toEqual({ kind: 'NOT_FOUND' });
      expect(String(query.mock.calls[0]?.[0])).toContain('pg_advisory_xact_lock(hashtext($1))');
      expect(query.mock.calls[0]?.[1]).toEqual(['u1']);
      expect(String(query.mock.calls[1]?.[0])).toContain('FOR UPDATE');
    });

    it('should revoke the whole family for a revoked row and report REUSED', async () => {
      const { repo, query } = build([[], [session({ revoked_at: NOW })], [[], 2]]);

      await expect(repo.rotateSession(input())).resolves.toEqual({ kind: 'REUSED', userId: 'u1' });
      expect(String(query.mock.calls[2]?.[0])).toContain('WHERE user_id = $1 AND revoked_at IS NULL');
    });

    it('should report EXPIRED without revoking anything', async () => {
      const { repo, query } = build([[], [session({ expires_at: new Date('2026-01-09T00:00:00Z') })]]);

      await expect(repo.rotateSession(input())).resolves.toEqual({ kind: 'EXPIRED' });
      expect(query).toHaveBeenCalledTimes(2);
    });

    it('should revoke the family and report USER_INACTIVE for a suspended account or a missing user', async () => {
      const suspended = build([[], [session()], [{ ...userRow, status: 'SUSPENDED' }], [[], 1]]);
      const missing = build([[], [session()], [], [[], 1]]);

      await expect(suspended.repo.rotateSession(input())).resolves.toEqual({ kind: 'USER_INACTIVE', userId: 'u1' });
      await expect(missing.repo.rotateSession(input())).resolves.toEqual({ kind: 'USER_INACTIVE', userId: 'u1' });
    });

    it('should insert the replacement first and then revoke the old row pointing at it', async () => {
      const { repo, query } = build([[], [session()], [userRow], [{ id: 'new-id' }], [[], 1]]);

      const outcome = await repo.rotateSession(input());

      expect(outcome).toMatchObject({ kind: 'ROTATED', user: { id: 'u1' } });
      expect(String(query.mock.calls[3]?.[0])).toContain('INSERT INTO identity.refresh_session');
      expect(String(query.mock.calls[4]?.[0])).toContain('revoked_at = $2, replaced_by_id = $3');
      expect(query.mock.calls[4]?.[1]).toEqual(['s1', NOW, 'new-id']);
    });

    it('should abort as invalid, changing nothing, when the locked row belongs to another user than the pre-read said', async () => {
      const { repo, query } = build([[], [session({ user_id: 'someone-else' })]]);

      await expect(repo.rotateSession(input())).resolves.toEqual({ kind: 'NOT_FOUND' });
      expect(query).toHaveBeenCalledTimes(2);
    });

    it('should report STALE, changing nothing, when the roles changed since the seller standing was loaded', async () => {
      const { repo, query } = build([[], [session()], [{ ...userRow, roles: ['BUYER', 'SELLER'] }]]);

      await expect(repo.rotateSession(input())).resolves.toEqual({ kind: 'STALE' });
      expect(query).toHaveBeenCalledTimes(3);
    });

    it('should issue only queries inside the rotation transaction: no callback, no second source', async () => {
      const { repo, query } = build([[], [session()], [userRow], [{ id: 'n' }], [[], 1]]);

      await repo.rotateSession(input());

      expect(query.mock.calls.every((c) => typeof c[0] === 'string')).toBe(true);
    });
  });

  it('should revoke a session by hash only while it is active, reporting the row count', async () => {
    const { repo, query } = build([[{ user_id: 'u1' }], undefined, [[], 1], [{ user_id: 'u1' }], undefined, [[], 0], []]);

    await expect(repo.revokeSessionByHash(HASH, NOW)).resolves.toBe(1);
    await expect(repo.revokeSessionByHash(HASH, NOW)).resolves.toBe(0);
    // Owner lookup, then the per-user advisory lock BEFORE the update (same order as change/reset bulk revokes).
    expect(String(query.mock.calls[1]?.[0])).toContain('pg_advisory_xact_lock');
    expect(String(query.mock.calls[2]?.[0])).toContain('token_hash = $1 AND revoked_at IS NULL');
    // An unknown hash touches nothing.
    await expect(repo.revokeSessionByHash(HASH, NOW)).resolves.toBe(0);
  });

  it('should revoke every active session under the per-user advisory lock and return the count', async () => {
    const { repo, query } = build([[], [[], 4]]);

    await expect(repo.revokeAllSessions('u1', NOW)).resolves.toBe(4);
    expect(String(query.mock.calls[0]?.[0])).toContain('pg_advisory_xact_lock');
  });

  it('should read a bare array result as a row count too', async () => {
    const { repo } = build([[], [{ id: 'a' }, { id: 'b' }]]);

    await expect(repo.revokeAllSessions('u1', NOW)).resolves.toBe(2);
  });

  it('should look a session owner and a user up by id', async () => {
    const { repo } = build([[{ user_id: 'u1' }], [], [userRow]]);

    await expect(repo.findSessionOwner(HASH)).resolves.toBe('u1');
    await expect(repo.findSessionOwner(HASH)).resolves.toBeNull();
    await expect(repo.findUserById('u1')).resolves.toMatchObject({ id: 'u1' });
  });

  describe('registration, verification and OAuth (SQL order; the real-database behaviour is in apps/api/test)', () => {
    const event = { aggregateType: 'identity.user', aggregateId: 'u1', topic: 'auth.email_verification_requested', eventType: 'auth.email_verification_requested', eventVersion: 1, payload: {} as never, occurredAt: NOW };
    const buyer = {
      id: 'u1', email: 'a@b.co', fullName: 'A', accountType: 'B2C' as const, passwordHash: 'h', verificationTokenHash: 't'.repeat(64), verificationExpiresAt: NOW,
      session: { tokenHash: 's'.repeat(64), expiresAt: NOW, deviceMetadata: null, now: NOW }, event, now: NOW,
    };
    const sql = (query: jest.Mock): string[] => query.mock.calls.map((c) => String(c[0]));
    const idx = (all: string[], needle: string): number => all.findIndex((q) => q.includes(needle));
    const lockedUserRow = { ...userRow, email_verified: false, roles: ['BUYER'] };

    it('should take the email lock, find nothing, then insert the user, token, session and outbox row', async () => {
      const { repo, query, outbox } = build([undefined, [], undefined, undefined, [{ id: 's1' }]]);

      await expect(repo.registerBuyer(buyer)).resolves.toEqual({ kind: 'CREATED' });

      const all = sql(query);
      expect(all[0]).toContain("pg_advisory_xact_lock(hashtext($1))");
      expect(query.mock.calls[0]?.[1]).toEqual(['identity-email:a@b.co']);
      expect(idx(all, 'INSERT INTO identity."user"')).toBeGreaterThan(0);
      expect(idx(all, 'INSERT INTO identity.email_verification_token')).toBeGreaterThan(idx(all, 'INSERT INTO identity."user"'));
      expect(outbox.append).toHaveBeenCalledWith(event, expect.anything());
    });

    it('should REPLACE an unverified password-only buyer: user lock, then update, delete tokens, revoke sessions, new token/session/event', async () => {
      const { repo, query, outbox } = build([undefined, [{ ...lockedUserRow, id: 'u1' }], undefined, [lockedUserRow], [], undefined, undefined, undefined, [[], 0], undefined, [{ id: 's1' }]]);

      await expect(repo.registerBuyer(buyer)).resolves.toEqual({ kind: 'REPLACED' });

      const all = sql(query);
      expect(idx(all, 'pg_advisory_xact_lock(hashtext($1))')).toBe(0);
      expect(all.filter((q) => q.includes('pg_advisory_xact_lock')).length).toBe(2); // email lock, then user lock
      expect(idx(all, 'UPDATE identity."user" SET password_hash')).toBeGreaterThan(idx(all, 'FOR UPDATE'));
      expect(idx(all, 'DELETE FROM identity.email_verification_token')).toBeGreaterThan(0);
      expect(idx(all, 'DELETE FROM identity.password_reset_token')).toBeGreaterThan(0);
      expect(idx(all, 'UPDATE identity.refresh_session SET revoked_at')).toBeGreaterThan(0);
      expect(outbox.append).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a verified account', { ...lockedUserRow, email_verified: true }, []],
      ['an OAuth-linked account', lockedUserRow, [{ '?column?': 1 }]],
      ['a seller account', { ...lockedUserRow, roles: ['SELLER'] }, []],
      ['a suspended account', { ...lockedUserRow, status: 'SUSPENDED' }, []],
      ['an account with no password', { ...lockedUserRow, password_hash: null }, []],
    ])('should answer CONFLICT and write nothing for %s', async (_label, locked, links) => {
      const { repo, query, outbox } = build([undefined, [{ ...locked, id: 'u1' }], undefined, [locked], links]);

      await expect(repo.registerBuyer(buyer)).resolves.toEqual({ kind: 'CONFLICT' });

      expect(idx(sql(query), 'UPDATE identity."user"')).toBe(-1);
      expect(outbox.append).not.toHaveBeenCalled();
    });

    it('should answer RETRY when the address belongs to another id than the service read, and when the insert hits the unique index', async () => {
      const other = build([undefined, [{ ...lockedUserRow, id: 'someone-else' }]]);
      const raced = build([undefined, []]);
      raced.query.mockImplementationOnce(() => Promise.resolve(undefined)).mockImplementationOnce(() => Promise.resolve([])).mockImplementationOnce(() => Promise.reject(Object.assign(new Error('dup'), { code: '23505' })));

      await expect(other.repo.registerBuyer(buyer)).resolves.toEqual({ kind: 'RETRY' });
      await expect(raced.repo.registerBuyer(buyer)).resolves.toEqual({ kind: 'RETRY' });
      expect(other.outbox.append).not.toHaveBeenCalled();
    });

    it('should rethrow any other database error from registerBuyer', async () => {
      const { repo, query } = build([]);
      query.mockImplementation(() => Promise.reject(Object.assign(new Error('connection terminated'), { code: '57P01' })));

      await expect(repo.registerBuyer(buyer)).rejects.toThrow('connection terminated');
    });

    it('should find the owner, take the per-user lock FIRST, then delete the token and verify the user (same order as resend and takeover)', async () => {
      const { repo, query } = build([[{ user_id: 'u1' }], undefined, [[{ user_id: 'u1' }], 1], [[{ id: 'u1' }], 1]]);

      await expect(repo.verifyEmail('h'.repeat(64), NOW)).resolves.toEqual({ kind: 'VERIFIED', userId: 'u1' });

      const all = sql(query);
      expect(all[0]).toContain('SELECT user_id FROM identity.email_verification_token');
      expect(all[1]).toContain('pg_advisory_xact_lock');
      expect(all[2]).toMatch(/DELETE FROM identity\.email_verification_token WHERE token_hash = \$1 AND expires_at > \$2 RETURNING/);
      expect(all[3]).toContain('UPDATE identity."user" SET email_verified = true');
    });

    it('should report INVALID without locking when no live token exists, and ALREADY_VERIFIED when the user was verified meanwhile', async () => {
      const none = build([[]]);
      await expect(none.repo.verifyEmail('h', NOW)).resolves.toEqual({ kind: 'INVALID' });
      expect(sql(none.query).some((q) => q.includes('pg_advisory'))).toBe(false);
      await expect(build([[{ user_id: 'u1' }], undefined, [[{ user_id: 'u1' }], 1], [[], 0]]).repo.verifyEmail('h', NOW)).resolves.toEqual({ kind: 'ALREADY_VERIFIED' });
      // the token was consumed by a concurrent presentation between the pre-read and the lock
      await expect(build([[{ user_id: 'u1' }], undefined, [[], 0]]).repo.verifyEmail('h', NOW)).resolves.toEqual({ kind: 'INVALID' });
    });

    const resend = { userId: 'u1', tokenHash: 'n'.repeat(64), expiresAt: NOW, rawToken: 'r'.repeat(64), now: NOW };

    it('should take the user lock BEFORE reading the row, replace the token and queue an event built from the row (portal from roles)', async () => {
      const { repo, query, outbox } = build([undefined, [{ ...userRow, email_verified: false, roles: ['SELLER'] }], undefined, undefined]);

      await expect(repo.resendVerification(resend)).resolves.toEqual({ kind: 'QUEUED' });

      const all = sql(query);
      expect(all[0]).toContain('pg_advisory_xact_lock');
      expect(all[1]).toContain('FOR UPDATE');
      expect(all[2]).toContain('DELETE FROM identity.email_verification_token WHERE user_id');
      expect(outbox.append.mock.calls[0]![0]).toMatchObject({ aggregateId: 'u1', payload: { email: 'a@b.c', full_name: 'A', portal: 'SELLER', verification_token: 'r'.repeat(64) } });
    });

    it.each([
      ['NOT_FOUND', []],
      ['INACTIVE', [{ ...userRow, status: 'SUSPENDED', email_verified: false }]],
      ['ALREADY_VERIFIED', [userRow]],
      ['NO_PORTAL', [{ ...userRow, email_verified: false, roles: ['ADMIN'] }]],
    ])('should answer %s without writing a token or an event', async (kind, rows) => {
      const { repo, query, outbox } = build([undefined, rows]);

      await expect(repo.resendVerification(resend)).resolves.toEqual({ kind });
      expect(query).toHaveBeenCalledTimes(2);
      expect(outbox.append).not.toHaveBeenCalled();
    });

    const profile = (over: Record<string, unknown> = {}): Parameters<IdentityTypeOrmRepository['resolveOAuthAccount']>[0] => ({
      provider: 'GOOGLE', subject: 'g-1', email: 'a@b.co', emailAssertedVerified: true, name: 'A',
      verification: { tokenHash: 'v'.repeat(64), rawToken: 'w'.repeat(64), expiresAt: NOW }, ...over,
    });

    it('should create a Google account PRE-VERIFIED with no verification token or event', async () => {
      const { repo, query, outbox } = build([undefined, [], [], [{ id: 'new-1' }], undefined]);

      await expect(repo.resolveOAuthAccount(profile(), NOW)).resolves.toEqual({ kind: 'OK', userId: 'new-1', created: true, takeover: false });

      expect(query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO identity."user"'))?.[1]).toEqual(['a@b.co', 'A', true, NOW]);
      expect(idx(sql(query), 'email_verification_token')).toBe(-1);
      expect(outbox.append).not.toHaveBeenCalled();
    });

    it('should create a Facebook account UNVERIFIED with a link row of verified_email NULL, a token and the registration event, together', async () => {
      const { repo, query, outbox } = build([undefined, [], [], [{ id: 'new-1' }], undefined, undefined]);

      await expect(repo.resolveOAuthAccount(profile({ provider: 'FACEBOOK', emailAssertedVerified: false }), NOW)).resolves.toMatchObject({ kind: 'OK', created: true });

      expect(query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO identity."user"'))?.[1]).toEqual(['a@b.co', 'A', false, NOW]);
      expect(query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO identity.oauth_identity'))?.[1]).toEqual(['new-1', 'FACEBOOK', 'g-1', null, NOW]);
      expect(idx(sql(query), 'INSERT INTO identity.email_verification_token')).toBeGreaterThan(0);
      expect(outbox.append.mock.calls[0]![0]).toMatchObject({ aggregateId: 'new-1', payload: { portal: 'BUYER', email: 'a@b.co', full_name: 'A', user_id: 'new-1', verification_token: 'w'.repeat(64) } });
    });

    it('should take the per-user lock BEFORE the row lock and BEFORE revoking sessions in the takeover, and clear password, tokens and reset tokens', async () => {
      const unverified = { ...userRow, id: 'u1', email_verified: false, roles: ['BUYER'] };
      const { repo, query } = build([undefined, [], [unverified], undefined, [unverified], [], undefined, undefined, undefined, undefined, undefined]);

      await expect(repo.resolveOAuthAccount(profile(), NOW)).resolves.toEqual({ kind: 'OK', userId: 'u1', created: false, takeover: true });

      const all = sql(query);
      const userLock = all.findIndex((q, i) => i > 0 && q.includes('pg_advisory_xact_lock'));
      expect(userLock).toBeGreaterThan(0);
      expect(userLock).toBeLessThan(idx(all, 'FOR UPDATE'));
      expect(idx(all, 'FOR UPDATE')).toBeLessThan(idx(all, 'UPDATE identity.refresh_session SET revoked_at'));
      expect(idx(all, 'password_hash = NULL')).toBeGreaterThan(0);
      expect(idx(all, 'DELETE FROM identity.email_verification_token')).toBeGreaterThan(0);
      expect(idx(all, 'DELETE FROM identity.password_reset_token')).toBeGreaterThan(0);
    });

    it('should retry the lookup ONCE after a unique violation (a concurrent register or sign-in took the address), then succeed', async () => {
      const { repo, query } = build([]);
      let userInserts = 0;
      query.mockImplementation((sqlText: string) => {
        if (String(sqlText).includes('INSERT INTO identity."user"')) {
          userInserts += 1;
          return userInserts === 1 ? Promise.reject(Object.assign(new Error('dup'), { code: '23505' })) : Promise.resolve([{ id: 'new-1' }]);
        }
        return Promise.resolve([]);
      });

      await expect(repo.resolveOAuthAccount(profile(), NOW)).resolves.toMatchObject({ kind: 'OK', userId: 'new-1', created: true });
      expect(userInserts).toBe(2);
    });

    it('should not retry a second time: a second unique violation, or any other error, propagates', async () => {
      const dup = build([]);
      dup.query.mockImplementation((q: string) => (String(q).includes('INSERT INTO identity."user"') ? Promise.reject(Object.assign(new Error('dup'), { driverError: { code: '23505' } })) : Promise.resolve([])));
      const down = build([]);
      down.query.mockImplementation(() => Promise.reject(new Error('connection terminated')));

      await expect(dup.repo.resolveOAuthAccount(profile(), NOW)).rejects.toThrow('dup');
      await expect(down.repo.resolveOAuthAccount(profile(), NOW)).rejects.toThrow('connection terminated');
    });
  });
});

describe('IdentityTypeOrmRepository password recovery', () => {
  const NOW2 = new Date('2026-01-10T00:00:00Z');
  const sql = (query: jest.Mock): string[] => query.mock.calls.map((c) => String(c[0]));
  const forgot = { email: 'a@b.c', portal: 'SELLER' as const, tokenHash: 't'.repeat(64), rawToken: 'r'.repeat(64), expiresAt: new Date('2026-01-10T01:00:00Z'), now: NOW2 };

  it('should lock the user, replace the portal token and append the event in one transaction for an eligible account', async () => {
    const { repo, query, outbox } = build([[{ id: 'u1' }], undefined, [{ ...userRow, roles: ['BUYER', 'SELLER'], password_hash: null }], undefined, undefined]);
    // lookup, lock, row, DELETE, INSERT

    await expect(repo.requestPasswordReset(forgot)).resolves.toEqual({ kind: 'QUEUED' });

    const statements = sql(query);
    expect(statements[1]).toContain('pg_advisory_xact_lock');
    expect(statements[3]).toContain('DELETE FROM identity.password_reset_token WHERE user_id = $1 AND portal = $2');
    expect(statements[4]).toContain('INSERT INTO identity.password_reset_token');
    expect(query.mock.calls[4]?.[1]).toEqual(['u1', forgot.tokenHash, 'SELLER', forgot.expiresAt, NOW2, true]);
    const event = outbox.append.mock.calls[0]![0] as { topic: string; payload: Record<string, unknown> };
    expect(event.topic).toBe('auth.password_reset_requested');
    expect(event.payload).toMatchObject({ user_id: 'u1', portal: 'SELLER', has_local_password: false, reset_token: forgot.rawToken, full_name: 'A' });
  });

  it('should run the same statements against a random id for an unknown address and write no token and no event', async () => {
    const known = build([[{ id: 'u1' }], undefined, [{ ...userRow, roles: ['SELLER'] }], undefined, undefined]);
    const unknown = build([[], undefined, [], undefined, undefined]);

    await known.repo.requestPasswordReset(forgot);
    await expect(unknown.repo.requestPasswordReset(forgot)).resolves.toEqual({ kind: 'NOOP' });

    // Deterministic parity: the same number and the same shape of statements for a known and an unknown address.
    const shape = (q: jest.Mock): string[] => sql(q).map((x) => x.replace(/\s+/g, ' ').slice(0, 40));
    expect(shape(unknown.query)).toEqual(shape(known.query));
    expect(unknown.query.mock.calls[4]?.[1]?.[5]).toBe(false);
    expect(unknown.outbox.append).not.toHaveBeenCalled();
  });

  it.each([
    ['without the portal role', { ...userRow, roles: ['BUYER'] }],
    ['suspended', { ...userRow, roles: ['SELLER'], status: 'SUSPENDED' }],
  ])('should be a silent no-op for an account %s', async (_n, row) => {
    const { repo, outbox } = build([[{ id: 'u1' }], undefined, [row], undefined, undefined]);

    await expect(repo.requestPasswordReset(forgot)).resolves.toEqual({ kind: 'NOOP' });
    expect(outbox.append).not.toHaveBeenCalled();
  });

  it('should find a token owner only by hash, portal and unexpired', async () => {
    const { repo, query } = build([[{ user_id: 'u1' }]]);

    await expect(repo.findResetTokenOwner('h', 'BUYER', NOW2)).resolves.toBe('u1');
    expect(String(query.mock.calls[0]![0])).toContain('portal = $2 AND expires_at > $3');
  });

  it('should reset in the lock order user lock, row lock, token DELETE RETURNING, UPDATE RETURNING, revoke, event', async () => {
    const { repo, query, outbox } = build([undefined, [userRow], [[{ user_id: 'u1' }], 1], [[{ email: 'a@b.c', full_name: 'A' }], 1], undefined, undefined, undefined, [[], 3]]);

    await expect(repo.resetPassword({ tokenHash: 'h', portal: 'BUYER', expectedUserId: 'u1', passwordHash: 'newhash', now: NOW2 })).resolves.toEqual({ kind: 'RESET', userId: 'u1' });

    const statements = sql(query);
    expect(statements[0]).toContain('pg_advisory_xact_lock');
    expect(statements[1]).toContain('FOR UPDATE');
    expect(statements[2]).toContain('DELETE FROM identity.password_reset_token WHERE token_hash = $1 AND portal = $2 AND user_id = $3 AND expires_at > $4');
    expect(statements[2]).toContain('RETURNING');
    expect(statements[3]).toContain('RETURNING email, full_name');
    expect(statements[3]).toContain('email_verified = true');
    expect(statements[5]).toContain('DELETE FROM identity.oauth_identity WHERE user_id = $1 AND verified_email IS NULL');
    expect(statements[6]).toContain('DELETE FROM identity.email_verification_token');
    expect(statements[7]).toContain('UPDATE identity.refresh_session SET revoked_at');
    expect(statements[7]).not.toContain('token_hash');
    expect(outbox.append.mock.calls[0]![0]).toMatchObject({ topic: 'auth.password_changed', payload: { changed_method: 'PASSWORD_RESET_LINK', email: 'a@b.c', full_name: 'A' } });
  });

  it.each([
    ['the token is already spent', [undefined, [userRow], [[], 0]]],
    ['the account is suspended', [undefined, [{ ...userRow, status: 'SUSPENDED' }]]],
    ['the account lost the portal role', [undefined, [{ ...userRow, roles: ['SELLER'] }]]],
    ['the account is gone', [undefined, []]],
  ])('should answer INVALID without writing when %s', async (_n, script) => {
    const { repo, query, outbox } = build(script);

    await expect(repo.resetPassword({ tokenHash: 'h', portal: 'BUYER', expectedUserId: 'u1', passwordHash: 'n', now: NOW2 })).resolves.toEqual({ kind: 'INVALID' });
    expect(sql(query).some((s) => s.startsWith('UPDATE'))).toBe(false);
    expect(outbox.append).not.toHaveBeenCalled();
  });

  const change = { userId: 'u1', expectedPasswordHash: 'h', passwordHash: 'newhash', keepSessionHash: 'k'.repeat(64), now: NOW2 };

  it('should change under the user lock, keep only the caller session, drop pending reset links and append ACCOUNT_SETTING', async () => {
    const { repo, query, outbox } = build([undefined, [userRow], [{}], [[{ email: 'a@b.c', full_name: 'A' }], 1], undefined, undefined]);

    await expect(repo.changePassword(change)).resolves.toEqual({ kind: 'CHANGED' });

    const statements = sql(query);
    expect(statements[0]).toContain('pg_advisory_xact_lock');
    expect(statements[4]).toContain('token_hash <> $2 AND revoked_at IS NULL');
    expect(query.mock.calls[4]![1]).toEqual(['u1', change.keepSessionHash, NOW2]);
    expect(statements[5]).toContain('DELETE FROM identity.password_reset_token WHERE user_id = $1');
    expect(outbox.append.mock.calls[0]![0]).toMatchObject({ topic: 'auth.password_changed', payload: { changed_method: 'ACCOUNT_SETTING' } });
  });

  it.each([
    ['STALE', [undefined, [{ ...userRow, password_hash: 'someone-else' }]]],
    ['INACTIVE', [undefined, [{ ...userRow, status: 'BANNED' }]]],
    ['SESSION_INVALID', [undefined, [userRow], []]],
  ])('should answer %s and write nothing', async (kind, script) => {
    const { repo, query, outbox } = build(script);

    await expect(repo.changePassword({ ...change, expectedPasswordHash: 'h' })).resolves.toEqual({ kind });
    expect(sql(query).some((s) => s.startsWith('UPDATE'))).toBe(false);
    expect(outbox.append).not.toHaveBeenCalled();
  });
});
