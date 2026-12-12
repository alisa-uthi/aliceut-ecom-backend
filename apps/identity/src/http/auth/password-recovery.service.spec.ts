import { BadRequestException } from '@nestjs/common';

import { ServiceBusyError, ServiceUnavailableError, TooManyRequestsError, UnauthorizedError } from '@lib/shared';

import { PasswordRecoveryService } from './password-recovery.service';
import type { PasswordService } from './password.service';
import type { RevocationBumper } from './revocation-bumper';
import type { IdentityOptions } from '../../config/identity.options';
import { hashResetToken } from '../../domain/password-event';
import { hashRefreshToken } from '../../domain/refresh-token';
import type { ChangePasswordInput, IIdentityRepository, ResetPasswordInput, UserRecord } from '../../domain/repositories/identity.repository.interface';

const NOW = new Date('2026-01-10T00:00:00Z');
const OPTIONS = { forgotGlobalPerMinute: 300, forgotMinResponseMs: 0 } as IdentityOptions;
const TOKEN = 'a'.repeat(64);
const COOKIE = 'c'.repeat(64);
const user = (over: Partial<UserRecord> = {}): UserRecord => ({ id: 'u1', email: 'a@b.c', fullName: 'A', roles: ['BUYER'], emailVerified: true, accountType: 'B2C', passwordHash: '$argon2id$old', status: 'ACTIVE', ...over });

interface Over {
  limiter?: (key: string) => Promise<unknown>;
  owner?: string | null;
  reset?: { kind: string; userId?: string };
  change?: { kind: string };
  byId?: UserRecord | null;
  verify?: boolean;
  minMs?: number;
  session?: boolean;
}

function build(over: Over = {}) {
  const repository = {
    requestPasswordReset: jest.fn().mockResolvedValue({ kind: 'QUEUED' }),
    findResetTokenOwner: jest.fn().mockResolvedValue(over.owner === undefined ? 'u1' : over.owner),
    resetPassword: jest.fn().mockResolvedValue(over.reset ?? { kind: 'RESET', userId: 'u1' }),
    changePassword: jest.fn().mockResolvedValue(over.change ?? { kind: 'CHANGED' }),
    hasActiveSession: jest.fn().mockResolvedValue(over.session ?? true),
    findUserById: jest.fn().mockResolvedValue(over.byId === undefined ? user() : over.byId),
  };
  const passwords = { hashForRecovery: jest.fn().mockResolvedValue('$argon2id$new'), verify: jest.fn().mockResolvedValue(over.verify ?? true) };
  const limiter = { release: jest.fn().mockResolvedValue(undefined), consume: jest.fn().mockImplementation((key: string) => (over.limiter ? over.limiter(key) : Promise.resolve({ allowed: true, limit: 3, remaining: 2, retryAfterSeconds: 60 }))) };
  const bumper = { bump: jest.fn().mockResolvedValue(true) };
  const service = new PasswordRecoveryService(
    repository as unknown as IIdentityRepository,
    passwords as unknown as PasswordService,
    limiter as never,
    bumper as unknown as RevocationBumper,
    () => NOW,
    { ...OPTIONS, forgotMinResponseMs: over.minMs ?? 0 },
  );
  return { service, repository, passwords, limiter, bumper };
}

describe('PasswordRecoveryService.forgotPassword', () => {
  it('should spend the global and the hashed per-address budget, then mint a 60 minute token and hand only its hash and the raw token to the repository', async () => {
    const { service, repository, limiter } = build();

    await service.forgotPassword({ email: '  Ada@Example.COM ', portal: 'SELLER' });

    const keys = limiter.consume.mock.calls.map((c) => c[0] as string);
    expect(keys[1]).toBe('rl:auth-forgot:global');
    expect(keys[0]).toMatch(/^rl:auth-forgot:email:[0-9a-f]{64}$/);
    expect(keys[0]).not.toContain('ada');
    expect(limiter.consume.mock.calls[0]).toEqual([keys[0], 3, 3600]);
    const input = repository.requestPasswordReset.mock.calls[0]![0] as { email: string; portal: string; tokenHash: string; rawToken: string; expiresAt: Date; now: Date };
    expect(input).toMatchObject({ email: 'ada@example.com', portal: 'SELLER', now: NOW });
    expect(input.rawToken).toMatch(/^[0-9a-f]{64}$/);
    expect(input.tokenHash).toBe(hashResetToken(input.rawToken));
    expect(input.expiresAt.getTime() - NOW.getTime()).toBe(3600_000);
  });

  it('should behave identically for a no-op outcome (unknown, ineligible): it resolves with no value', async () => {
    const { service, repository } = build();
    repository.requestPasswordReset.mockResolvedValue({ kind: 'NOOP' });

    await expect(service.forgotPassword({ email: 'ghost@example.com', portal: 'BUYER' })).resolves.toBeUndefined();
  });

  it('should answer 429 with Retry-After when the address budget is spent, before anything is written', async () => {
    const { service, repository } = build({ limiter: (k) => Promise.resolve({ allowed: !k.includes(':email:'), limit: 3, remaining: 0, retryAfterSeconds: 1234 }) });

    const error = await service.forgotPassword({ email: 'a@b.c', portal: 'BUYER' }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TooManyRequestsError);
    expect(repository.requestPasswordReset).not.toHaveBeenCalled();
  });

  it('should answer 429 when the global ceiling is hit', async () => {
    const { service, repository } = build({ limiter: (k) => Promise.resolve({ allowed: !k.includes(':global'), limit: 300, remaining: 0, retryAfterSeconds: 5 }) });

    await expect(service.forgotPassword({ email: 'a@b.c', portal: 'BUYER' })).rejects.toBeInstanceOf(TooManyRequestsError);
    expect(repository.requestPasswordReset).not.toHaveBeenCalled();
  });

  it('should not burn the global budget for a request refused on its own address', async () => {
    const { service, limiter } = build({ limiter: () => Promise.resolve({ allowed: false, limit: 3, remaining: 0, retryAfterSeconds: 5 }) });

    await expect(service.forgotPassword({ email: 'a@b.c', portal: 'BUYER' })).rejects.toBeInstanceOf(TooManyRequestsError);
    expect(limiter.consume).toHaveBeenCalledTimes(1);
    expect(String(limiter.consume.mock.calls[0]![0])).toContain(':email:');
  });

  it('should fail closed with 503 when Redis cannot be read', async () => {
    const { service, repository } = build({ limiter: () => Promise.reject(new Error('redis down')) });

    await expect(service.forgotPassword({ email: 'a@b.c', portal: 'BUYER' })).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(repository.requestPasswordReset).not.toHaveBeenCalled();
  });

  it('should hold the response to the configured floor whatever the account', async () => {
    const { service } = build({ minMs: 120 });

    const started = Date.now();
    await service.forgotPassword({ email: 'a@b.c', portal: 'BUYER' });

    expect(Date.now() - started).toBeGreaterThanOrEqual(110);
  });
});

describe('PasswordRecoveryService.resetPassword', () => {
  const dto = { token: TOKEN, newPassword: 'NewPassw0rd', portal: 'BUYER' as const };

  it('should hash on the hash lane, consume by token hash and portal, then bump revoke_before', async () => {
    const { service, repository, passwords, bumper } = build();

    await service.resetPassword(dto);

    expect(passwords.hashForRecovery).toHaveBeenCalledWith('NewPassw0rd');
    expect(repository.findResetTokenOwner).toHaveBeenCalledWith(hashResetToken(TOKEN), 'BUYER', NOW);
    expect(repository.resetPassword).toHaveBeenCalledWith({ tokenHash: hashResetToken(TOKEN), portal: 'BUYER', expectedUserId: 'u1', passwordHash: '$argon2id$new', now: NOW } satisfies ResetPasswordInput);
    expect(bumper.bump).toHaveBeenCalledWith('u1', { attempts: 5, delayMs: 100 });
  });

  it('should spend the per-token budget (hashed key, 5 per hour) before looking anything up', async () => {
    const { service, limiter, repository } = build({ limiter: () => Promise.resolve({ allowed: false, limit: 5, remaining: 0, retryAfterSeconds: 9 }) });

    await expect(service.resetPassword(dto)).rejects.toBeInstanceOf(TooManyRequestsError);
    expect(limiter.consume.mock.calls[0]![0]).toMatch(/^rl:auth-reset:token:[0-9a-f]{64}$/);
    expect(limiter.consume.mock.calls[0]).toEqual([expect.any(String), 5, 3600]);
    expect(String(limiter.consume.mock.calls[0]![0])).not.toContain(TOKEN);
    expect(repository.findResetTokenOwner).not.toHaveBeenCalled();
  });

  it('should answer the generic 400 for a malformed token without Redis, a database read or a hash', async () => {
    const { service, repository, passwords, limiter } = build();

    await expect(service.resetPassword({ ...dto, token: 'nope' })).rejects.toThrow(new BadRequestException('Invalid or expired token'));
    expect(limiter.consume).not.toHaveBeenCalled();
    expect(repository.findResetTokenOwner).not.toHaveBeenCalled();
    expect(passwords.hashForRecovery).not.toHaveBeenCalled();
  });

  it('should answer the generic 400 for an unknown, expired or wrong-portal token without hashing the password', async () => {
    const { service, passwords, repository, bumper } = build({ owner: null });

    await expect(service.resetPassword(dto)).rejects.toThrow('Invalid or expired token');
    expect(passwords.hashForRecovery).not.toHaveBeenCalled();
    expect(repository.resetPassword).not.toHaveBeenCalled();
    expect(bumper.bump).not.toHaveBeenCalled();
  });

  it('should answer the same generic 400 when the transaction loses the token race or the account is ineligible, and not bump', async () => {
    const { service, bumper } = build({ reset: { kind: 'INVALID' } });

    await expect(service.resetPassword(dto)).rejects.toThrow(new BadRequestException('Invalid or expired token'));
    expect(bumper.bump).not.toHaveBeenCalled();
  });

  it('should surface a full hash queue as 503, write nothing and give the per-token attempt back', async () => {
    const { service, passwords, repository, limiter } = build();
    passwords.hashForRecovery.mockRejectedValue(new ServiceBusyError(2));

    await expect(service.resetPassword(dto)).rejects.toBeInstanceOf(ServiceBusyError);
    expect(repository.resetPassword).not.toHaveBeenCalled();
    expect(limiter.release).toHaveBeenCalledWith(limiter.consume.mock.calls[0]![0]);
  });

  it('should answer 503 and change nothing when Redis is down', async () => {
    const { service, repository, passwords } = build({ limiter: () => Promise.reject(new Error('down')) });

    await expect(service.resetPassword(dto)).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(repository.findResetTokenOwner).not.toHaveBeenCalled();
    expect(passwords.hashForRecovery).not.toHaveBeenCalled();
  });

  it('should still answer success when every revoke_before write fails (the password did change)', async () => {
    const { service, bumper } = build();
    bumper.bump.mockResolvedValue(false);

    await expect(service.resetPassword(dto)).resolves.toBeUndefined();
    expect(bumper.bump).toHaveBeenCalledTimes(1);
  });
});

describe('PasswordRecoveryService.changePassword', () => {
  const dto = { currentPassword: 'OldPassw0rd', newPassword: 'NewPassw0rd' };
  const REFUSED = 'Current password is incorrect';

  it('should check the session, verify the current password, hash on the recovery lane, keep the cookie session and bump with the long budget', async () => {
    const { service, repository, passwords, bumper, limiter } = build();

    await service.changePassword('u1', dto, COOKIE);

    expect(limiter.consume).toHaveBeenCalledWith('rl:auth-change-password:user:u1', 10, 900);
    expect(repository.hasActiveSession).toHaveBeenCalledWith('u1', hashRefreshToken(COOKIE), NOW);
    expect(passwords.verify).toHaveBeenCalledWith('$argon2id$old', 'OldPassw0rd');
    expect(passwords.hashForRecovery).toHaveBeenCalledWith('NewPassw0rd');
    expect(repository.changePassword).toHaveBeenCalledWith({ userId: 'u1', expectedPasswordHash: '$argon2id$old', passwordHash: '$argon2id$new', keepSessionHash: hashRefreshToken(COOKIE), now: NOW } satisfies ChangePasswordInput);
    expect(bumper.bump).toHaveBeenCalledWith('u1', { attempts: 5, delayMs: 100 });
  });

  it('should answer 401 "Session cookie missing" without any lookup when the cookie is absent or malformed', async () => {
    const { service, passwords, repository } = build();

    await expect(service.changePassword('u1', dto, undefined)).rejects.toThrow(new UnauthorizedError('Session cookie missing — sign in again'));
    await expect(service.changePassword('u1', dto, 'short')).rejects.toBeInstanceOf(UnauthorizedError);
    expect(repository.hasActiveSession).not.toHaveBeenCalled();
    expect(passwords.verify).not.toHaveBeenCalled();
  });

  it.each([
    ['a revoked, expired or foreign session', { session: false }],
    ['an OAuth-only account', { byId: user({ passwordHash: null }) }],
    ['a suspended account', { byId: user({ status: 'SUSPENDED' }) }],
    ['a vanished account', { byId: null }],
  ])('should give the uniform 401 for %s WITHOUT running argon2 (no password oracle)', async (_n, over) => {
    const { service, passwords, repository, bumper } = build(over);

    await expect(service.changePassword('u1', dto, COOKIE)).rejects.toThrow(new UnauthorizedError(REFUSED));
    expect(passwords.verify).not.toHaveBeenCalled();
    expect(passwords.hashForRecovery).not.toHaveBeenCalled();
    expect(repository.changePassword).not.toHaveBeenCalled();
    expect(bumper.bump).not.toHaveBeenCalled();
  });

  it('should answer the same 401 for a wrong password, hash nothing and write nothing', async () => {
    const { service, repository, bumper, passwords } = build({ verify: false });

    await expect(service.changePassword('u1', dto, COOKIE)).rejects.toThrow(new UnauthorizedError(REFUSED));
    expect(passwords.hashForRecovery).not.toHaveBeenCalled();
    expect(repository.changePassword).not.toHaveBeenCalled();
    expect(bumper.bump).not.toHaveBeenCalled();
  });

  it('should spend the per-user budget before anything else', async () => {
    const { service, passwords, repository } = build({ limiter: () => Promise.resolve({ allowed: false, limit: 10, remaining: 0, retryAfterSeconds: 30 }) });

    await expect(service.changePassword('u1', dto, COOKIE)).rejects.toBeInstanceOf(TooManyRequestsError);
    expect(repository.hasActiveSession).not.toHaveBeenCalled();
    expect(passwords.verify).not.toHaveBeenCalled();
  });

  it('should answer 503 and change nothing when Redis is down', async () => {
    const { service, repository } = build({ limiter: () => Promise.reject(new Error('down')) });

    await expect(service.changePassword('u1', dto, COOKIE)).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(repository.changePassword).not.toHaveBeenCalled();
  });

  it.each(['STALE', 'SESSION_INVALID', 'INACTIVE'])('should map the %s outcome to the SAME uniform 401 and not bump', async (kind) => {
    const { service, bumper } = build({ change: { kind } });

    await expect(service.changePassword('u1', dto, COOKIE)).rejects.toThrow(new UnauthorizedError(REFUSED));
    expect(bumper.bump).not.toHaveBeenCalled();
  });

  it('should still answer success when every revoke_before write fails (the password did change)', async () => {
    const { service, bumper } = build();
    bumper.bump.mockResolvedValue(false);

    await expect(service.changePassword('u1', dto, COOKIE)).resolves.toBeUndefined();
  });
});
