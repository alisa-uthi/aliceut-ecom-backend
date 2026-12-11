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
function build(script: Array<unknown>): { repo: IdentityTypeOrmRepository; query: jest.Mock } {
  const query = jest.fn().mockImplementation(() => Promise.resolve(script.shift()));
  const manager = { query };
  const dataSource = { query, manager, transaction: (cb: (m: unknown) => Promise<unknown>) => cb(manager) } as unknown as DataSource;
  return { repo: new IdentityTypeOrmRepository(dataSource), query };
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

    await repo.createSession({ userId: 'u1', tokenHash: HASH, expiresAt: NOW, deviceMetadata: { userAgent: 'ua', ip: '1.1.1.1' }, now: NOW });

    expect(query.mock.calls[0]?.[1]).toEqual(['u1', HASH, NOW, JSON.stringify({ userAgent: 'ua', ip: '1.1.1.1' }), NOW]);
  });

  it('should fail loudly when the insert returns no id', async () => {
    await expect(build([[]]).repo.createSession({ userId: 'u1', tokenHash: HASH, expiresAt: NOW, deviceMetadata: null, now: NOW })).rejects.toThrow('no id');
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
    const { repo, query } = build([[[], 1], [[], 0]]);

    await expect(repo.revokeSessionByHash(HASH, NOW)).resolves.toBe(1);
    await expect(repo.revokeSessionByHash(HASH, NOW)).resolves.toBe(0);
    expect(String(query.mock.calls[0]?.[0])).toContain('token_hash = $1 AND revoked_at IS NULL');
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
});
