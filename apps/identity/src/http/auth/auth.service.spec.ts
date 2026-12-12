import { createHash } from 'node:crypto';

import { ServiceUnavailableError, UnauthorizedError } from '@lib/shared';

import { AuthService } from './auth.service';
import type { LoginThrottle } from './login-throttle';
import type { OAuthStore } from './oauth-store';
import type { PasswordService } from './password.service';
import type { RevocationBumper } from './revocation-bumper';
import type { TokenService } from './token.service';
import { AccountSuspendedError, PortalMismatchError } from '../../domain/errors/identity-errors';
import { hashRefreshToken } from '../../domain/refresh-token';
import type { IIdentityRepository, RotationOutcome, UserRecord } from '../../domain/repositories/identity.repository.interface';

const NOW = new Date('2026-01-10T00:00:00Z');
const TOKEN = 'a'.repeat(64);
const DEVICE = { userAgent: 'jest', ip: '203.0.113.9' };

const user = (over: Partial<UserRecord> = {}): UserRecord => ({
  id: 'u1',
  email: 'consumer@aliceut.dev',
  fullName: 'Demo Consumer',
  roles: ['BUYER'],
  emailVerified: true,
  accountType: 'B2C',
  passwordHash: '$argon2id$stored',
  status: 'ACTIVE',
  ...over,
});

interface Opts {
  user?: UserRecord | null;
  passwordOk?: boolean;
  rotations?: RotationOutcome[];
  owner?: string | null;
  sellerError?: Error;
  throttleError?: Error;
  iatError?: Error;
  codeOwner?: { userId: string; challenge: string } | null;
}

function build(opts: Opts = {}) {
  const rotations = [...(opts.rotations ?? [{ kind: 'NOT_FOUND' }])];
  const repository = {
    findUserByEmail: jest.fn().mockResolvedValue(opts.user === undefined ? user() : opts.user),
    findUserById: jest.fn().mockResolvedValue(opts.user === undefined ? user() : opts.user),
    findSessionOwner: jest.fn().mockResolvedValue(opts.owner === undefined ? 'u1' : opts.owner),
    createSession: jest.fn().mockResolvedValue(true),
    rotateSession: jest.fn().mockImplementation(() => Promise.resolve(rotations.shift() ?? { kind: 'NOT_FOUND' })),
    revokeSessionByHash: jest.fn().mockResolvedValue(1),
    revokeAllSessions: jest.fn().mockResolvedValue(3),
  };
  const passwords = { verify: jest.fn().mockResolvedValue(opts.passwordOk ?? true) };
  const tokens = {
    nextIssuedAt: jest.fn().mockImplementation(() => (opts.iatError ? Promise.reject(opts.iatError) : Promise.resolve(1000))),
    signAccessToken: jest.fn().mockResolvedValue('access.jwt'),
    issueRefreshToken: jest.fn().mockReturnValue({ token: 'b'.repeat(64), hash: 'newhash', expiresAt: new Date('2026-01-17T00:00:00Z') }),
  };
  const throttle = { check: jest.fn().mockImplementation(() => (opts.throttleError ? Promise.reject(opts.throttleError) : Promise.resolve())) };
  const bumper = { bump: jest.fn().mockResolvedValue(true) };
  const oauthStore = { consumeCode: jest.fn().mockResolvedValue(opts.codeOwner === undefined ? null : opts.codeOwner) };
  const sellers = {
    findByUserId: jest.fn().mockImplementation(() => (opts.sellerError ? Promise.reject(opts.sellerError) : Promise.resolve({ kycStatus: 'APPROVED', suspensionStatus: 'ACTIVE' }))),
  };
  const service = new AuthService(
    repository as unknown as IIdentityRepository,
    passwords as unknown as PasswordService,
    tokens as unknown as TokenService,
    throttle as unknown as LoginThrottle,
    bumper as unknown as RevocationBumper,
    sellers,
    () => NOW,
    oauthStore as unknown as OAuthStore,
  );
  return { service, repository, passwords, tokens, sellers, bumper, throttle, oauthStore };
}

const login = { email: 'consumer@aliceut.dev', password: 'Consumer1234!', portal: 'BUYER' as const };

describe('AuthService.login', () => {
  it('should issue a session and store only the refresh token hash', async () => {
    const { service, repository, tokens } = build();

    const session = await service.login(login, DEVICE);

    expect(session.body).toEqual({
      accessToken: 'access.jwt',
      user: { id: 'u1', email: 'consumer@aliceut.dev', fullName: 'Demo Consumer', roles: ['BUYER'], emailVerified: true, accountType: 'B2C' },
    });
    expect(session.refreshToken).toBe('b'.repeat(64));
    expect(JSON.stringify(session.body)).not.toContain('b'.repeat(64));
    expect(tokens.signAccessToken).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }), null, 1000);
    expect(repository.createSession).toHaveBeenCalledWith({
      userId: 'u1',
      tokenHash: 'newhash',
      expiresAt: new Date('2026-01-17T00:00:00Z'),
      deviceMetadata: { userAgent: 'jest', ip: '203.0.113.9' },
      now: NOW,
      expectedPasswordHash: expect.any(String),
    });
  });

  it('should refuse the login with the generic 401 when a reset committed between the verification and the session write', async () => {
    const { service, repository } = build();
    repository.createSession.mockResolvedValue(false);

    await expect(service.login(login, DEVICE)).rejects.toThrow(UnauthorizedError);
  });

  it('should answer 403 account suspended (as before) when the login loses to a concurrent suspension', async () => {
    const { service, repository } = build();
    repository.createSession.mockResolvedValue(false);
    repository.findUserById.mockResolvedValue({ ...(await repository.findUserById('u1')), status: 'SUSPENDED' });

    await expect(service.login(login, DEVICE)).rejects.toBeInstanceOf(AccountSuspendedError);
  });

  it('should not add a password predicate to an OAuth-exchange session', async () => {
    const { service, repository, oauthStore } = build();
    oauthStore.consumeCode.mockResolvedValue({ userId: 'u1', challenge: createHash('sha256').update('v'.repeat(50)).digest('base64url') });

    await service.exchangeOauthCode('c'.repeat(64), 'v'.repeat(50), DEVICE);

    expect(repository.createSession.mock.calls[0]![0]).not.toHaveProperty('expectedPasswordHash');
  });

  it('should run the account and global throttle before the user lookup and before any hashing', async () => {
    const { service, throttle, repository, passwords } = build({ throttleError: new Error('limited') });

    await expect(service.login(login, DEVICE)).rejects.toThrow('limited');
    expect(throttle.check).toHaveBeenCalledWith('consumer@aliceut.dev');
    expect(repository.findUserByEmail).not.toHaveBeenCalled();
    expect(passwords.verify).not.toHaveBeenCalled();
  });

  it('should answer an unknown email and a wrong password with the same 401, verifying a hash both times', async () => {
    const unknown = build({ user: null, passwordOk: false });
    const wrong = build({ passwordOk: false });

    const a = await unknown.service.login(login, DEVICE).catch((e: unknown) => e);
    const b = await wrong.service.login(login, DEVICE).catch((e: unknown) => e);

    expect(a).toBeInstanceOf(UnauthorizedError);
    expect(b).toBeInstanceOf(UnauthorizedError);
    expect((a as Error).message).toBe((b as Error).message);
    expect(unknown.passwords.verify).toHaveBeenCalledWith(null, 'Consumer1234!');
    expect(wrong.passwords.verify).toHaveBeenCalledWith('$argon2id$stored', 'Consumer1234!');
    expect(unknown.repository.createSession).not.toHaveBeenCalled();
  });

  it('should treat an OAuth-only account (no password hash) as invalid credentials', async () => {
    const { service, passwords } = build({ user: user({ passwordHash: null }), passwordOk: false });

    await expect(service.login(login, DEVICE)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(passwords.verify).toHaveBeenCalledWith(null, 'Consumer1234!');
  });

  it.each(['SUSPENDED', 'BANNED'])('should forbid a %s account after the password checked out', async (status) => {
    const { service, repository } = build({ user: user({ status }) });

    await expect(service.login(login, DEVICE)).rejects.toBeInstanceOf(AccountSuspendedError);
    expect(repository.createSession).not.toHaveBeenCalled();
  });

  it('should not reveal a suspended account to someone without the password', async () => {
    const { service } = build({ user: user({ status: 'BANNED' }), passwordOk: false });

    await expect(service.login(login, DEVICE)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should forbid, not reject as 401, a correct password at a portal whose role is not held', async () => {
    const { service, repository } = build();

    await expect(service.login({ ...login, portal: 'SELLER' }, DEVICE)).rejects.toBeInstanceOf(PortalMismatchError);
    await expect(service.login({ ...login, portal: 'ADMIN' }, DEVICE)).rejects.toThrow('This account cannot sign in from this portal.');
    expect(repository.createSession).not.toHaveBeenCalled();
  });

  it('should not reveal a portal mismatch to someone without the password', async () => {
    const { service } = build({ passwordOk: false });

    await expect(service.login({ ...login, portal: 'ADMIN' }, DEVICE)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should let an unverified account sign in, carrying email_verified false', async () => {
    const { service, tokens } = build({ user: user({ emailVerified: false }) });

    const session = await service.login(login, DEVICE);

    expect(session.body.user.emailVerified).toBe(false);
    expect(tokens.signAccessToken).toHaveBeenCalledWith(expect.objectContaining({ emailVerified: false }), null, 1000);
  });

  it('should embed the seller standing for a seller, read through the port', async () => {
    const { service, tokens, sellers } = build({ user: user({ roles: ['SELLER'] }) });

    await service.login({ ...login, portal: 'SELLER' }, DEVICE);

    expect(sellers.findByUserId).toHaveBeenCalledWith('u1');
    expect(tokens.signAccessToken).toHaveBeenCalledWith(expect.anything(), { kycStatus: 'APPROVED', suspensionStatus: 'ACTIVE' }, 1000);
  });

  it('should leave no session behind when the seller-claims read throws', async () => {
    const { service, repository } = build({ user: user({ roles: ['SELLER'] }), sellerError: new Error('seller db down') });

    await expect(service.login({ ...login, portal: 'SELLER' }, DEVICE)).rejects.toThrow('seller db down');
    expect(repository.createSession).not.toHaveBeenCalled();
  });

  it('should leave no session behind when the revocation store cannot be read for the iat', async () => {
    const { service, repository } = build({ iatError: new ServiceUnavailableError() });

    await expect(service.login(login, DEVICE)).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(repository.createSession).not.toHaveBeenCalled();
  });

  it('should truncate an oversized user agent in the stored metadata', async () => {
    const { service, repository } = build();

    await service.login(login, { userAgent: 'x'.repeat(5000), ip: '1.1.1.1' });

    const meta = (repository.createSession.mock.calls[0]?.[0] as { deviceMetadata: { userAgent: string } }).deviceMetadata;
    expect(meta.userAgent).toHaveLength(256);
  });
});

describe('AuthService.refresh', () => {
  const rotated: RotationOutcome = { kind: 'ROTATED', user: user() };

  it('should pre-read, then rotate once and return a new access token and a new refresh token', async () => {
    const { service, repository } = build({ rotations: [rotated] });

    const session = await service.refresh(TOKEN, DEVICE);

    expect(session.refreshToken).toBe('b'.repeat(64));
    expect(session.body.accessToken).toBe('access.jwt');
    expect(repository.findSessionOwner).toHaveBeenCalledWith(hashRefreshToken(TOKEN));
    expect(repository.rotateSession).toHaveBeenCalledWith(
      expect.objectContaining({ presentedHash: hashRefreshToken(TOKEN), expectedUserId: 'u1', expectedRoles: ['BUYER'], newHash: 'newhash', now: NOW }),
    );
  });

  it('should load the seller standing and decide the iat BEFORE rotating, so a failure cannot strand a rotated session', async () => {
    const { service, repository, sellers, tokens } = build({ user: user({ roles: ['SELLER'] }), rotations: [{ kind: 'ROTATED', user: user({ roles: ['SELLER'] }) }] });
    const order: string[] = [];
    sellers.findByUserId.mockImplementation(() => { order.push('seller'); return Promise.resolve({ kycStatus: 'APPROVED', suspensionStatus: 'SUSPENDED' }); });
    tokens.nextIssuedAt.mockImplementation(() => { order.push('iat'); return Promise.resolve(1000); });
    repository.rotateSession.mockImplementation(() => { order.push('rotate'); return Promise.resolve({ kind: 'ROTATED', user: user({ roles: ['SELLER'] }) }); });

    await service.refresh(TOKEN, DEVICE);

    expect(order).toEqual(['seller', 'iat', 'rotate']);
    expect(tokens.signAccessToken).toHaveBeenCalledWith(expect.anything(), { kycStatus: 'APPROVED', suspensionStatus: 'SUSPENDED' }, 1000);
  });

  it('should not rotate when the seller read fails, so the presented token stays valid for a retry', async () => {
    const { service, repository } = build({ user: user({ roles: ['SELLER'] }), sellerError: new Error('seller db down') });

    await expect(service.refresh(TOKEN, DEVICE)).rejects.toThrow('seller db down');
    expect(repository.rotateSession).not.toHaveBeenCalled();
  });

  it('should not rotate when the revocation store cannot be read', async () => {
    const { service, repository } = build({ iatError: new ServiceUnavailableError() });

    await expect(service.refresh(TOKEN, DEVICE)).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(repository.rotateSession).not.toHaveBeenCalled();
  });

  it('should retry once when the roles changed between the pre-read and the lock (STALE), then succeed', async () => {
    const { service, repository } = build({ rotations: [{ kind: 'STALE' }, rotated] });

    await expect(service.refresh(TOKEN, DEVICE)).resolves.toMatchObject({ refreshToken: 'b'.repeat(64) });
    expect(repository.rotateSession).toHaveBeenCalledTimes(2);
  });

  it('should answer 401 after two STALE results', async () => {
    const { service } = build({ rotations: [{ kind: 'STALE' }, { kind: 'STALE' }] });

    await expect(service.refresh(TOKEN, DEVICE)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('should answer 401 without touching the database when the cookie is missing or malformed', async () => {
    const { service, repository } = build();

    await expect(service.refresh(undefined, DEVICE)).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(service.refresh('not-a-token', DEVICE)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(repository.findSessionOwner).not.toHaveBeenCalled();
  });

  it('should answer 401 for an unknown token', async () => {
    const { service, bumper, repository } = build({ owner: null });

    await expect(service.refresh(TOKEN, DEVICE)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(bumper.bump).not.toHaveBeenCalled();
    expect(repository.rotateSession).not.toHaveBeenCalled();
  });

  it('should answer 401 "Token expired" for an expired session without treating it as theft', async () => {
    const { service, bumper } = build({ rotations: [{ kind: 'EXPIRED' }] });

    await expect(service.refresh(TOKEN, DEVICE)).rejects.toThrow('Token expired');
    expect(bumper.bump).not.toHaveBeenCalled();
  });

  it('should treat reuse as theft: 401 and bump auth:revoke_before for the user', async () => {
    const { service, bumper } = build({ rotations: [{ kind: 'REUSED', userId: 'u1' }] });

    await expect(service.refresh(TOKEN, DEVICE)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(bumper.bump).toHaveBeenCalledWith('u1');
  });

  it('should refuse a session whose user is no longer ACTIVE and bump the revocation', async () => {
    const { service, bumper } = build({ rotations: [{ kind: 'USER_INACTIVE', userId: 'u1' }] });

    await expect(service.refresh(TOKEN, DEVICE)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(bumper.bump).toHaveBeenCalledWith('u1');
  });
});

describe('AuthService.logout and logoutAll', () => {
  it('should revoke the session named by the cookie hash, authenticated by the cookie alone', async () => {
    const { service, repository, bumper } = build();

    await service.logout(TOKEN);

    expect(repository.revokeSessionByHash).toHaveBeenCalledWith(hashRefreshToken(TOKEN), NOW);
    expect(bumper.bump).not.toHaveBeenCalled();
  });

  it('should be a successful no-op without a cookie or with a malformed one', async () => {
    const { service, repository } = build();

    await expect(service.logout(undefined)).resolves.toBeUndefined();
    await expect(service.logout('garbage')).resolves.toBeUndefined();
    expect(repository.revokeSessionByHash).not.toHaveBeenCalled();
  });

  it('should stay successful when the session is already revoked or unknown (0 rows)', async () => {
    const { service, repository } = build();
    repository.revokeSessionByHash.mockResolvedValue(0);

    await expect(service.logout(TOKEN)).resolves.toBeUndefined();
  });

  it('should revoke every session, then bump auth:revoke_before, and report the count', async () => {
    const { service, repository, bumper } = build();

    await expect(service.logoutAll('u1')).resolves.toEqual({ sessionsRevoked: 3 });
    expect(repository.revokeAllSessions).toHaveBeenCalledWith('u1', NOW);
    expect(bumper.bump).toHaveBeenCalledWith('u1');
  });
});

describe('AuthService.exchangeOauthCode', () => {
  const CODE = 'c'.repeat(64);
  const VERIFIER = 'v'.repeat(50);
  const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
  const spent = { userId: 'u1', challenge: CHALLENGE };

  it('should spend the code, check the verifier, issue a session and return the user at the top level', async () => {
    const { service, repository, oauthStore } = build({ codeOwner: spent });

    const session = await service.exchangeOauthCode(CODE, VERIFIER, DEVICE);

    expect(oauthStore.consumeCode).toHaveBeenCalledWith(CODE);
    expect(session.body).toEqual({ accessToken: 'access.jwt', user: expect.objectContaining({ id: 'u1', emailVerified: true }) });
    expect(session.refreshToken).toBe('b'.repeat(64));
    expect(repository.createSession).toHaveBeenCalledTimes(1);
  });

  it('should spend the code BEFORE comparing, so a wrong verifier burns it and issues nothing', async () => {
    const { service, repository, oauthStore } = build({ codeOwner: spent });

    await expect(service.exchangeOauthCode(CODE, 'x'.repeat(50), DEVICE)).rejects.toMatchObject({ message: 'Invalid or expired authorization code' });

    expect(oauthStore.consumeCode).toHaveBeenCalledTimes(1);
    expect(repository.createSession).not.toHaveBeenCalled();
  });

  it.each([
    ['a malformed code', 'nope', VERIFIER],
    ['an upper-case code', 'C'.repeat(64), VERIFIER],
    ['a malformed verifier', CODE, 'short'],
    ['a missing verifier', CODE, ''],
  ])('should answer 401 without touching Redis for %s', async (_label, code, verifier) => {
    const { service, oauthStore } = build({ codeOwner: spent });

    await expect(service.exchangeOauthCode(code, verifier, DEVICE)).rejects.toBeInstanceOf(UnauthorizedError);
    expect(oauthStore.consumeCode).not.toHaveBeenCalled();
  });

  it('should answer the same 401 for an unknown, expired or spent code', async () => {
    const { service, repository } = build({ codeOwner: null });

    await expect(service.exchangeOauthCode(CODE, VERIFIER, DEVICE)).rejects.toMatchObject({ message: 'Invalid or expired authorization code' });
    expect(repository.createSession).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing account', null],
    ['a suspended account', user({ status: 'SUSPENDED' })],
    ['a non-buyer account', user({ roles: ['SELLER'] })],
  ])('should answer the same 401 and issue no session for %s', async (_label, account) => {
    const { service, repository } = build({ user: account, codeOwner: spent });

    await expect(service.exchangeOauthCode(CODE, VERIFIER, DEVICE)).rejects.toMatchObject({ message: 'Invalid or expired authorization code' });
    expect(repository.createSession).not.toHaveBeenCalled();
  });

  it('should leave no session behind when the revocation store cannot be read', async () => {
    const { service, repository } = build({ codeOwner: spent, iatError: new ServiceUnavailableError() });

    await expect(service.exchangeOauthCode(CODE, VERIFIER, DEVICE)).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(repository.createSession).not.toHaveBeenCalled();
  });
});
