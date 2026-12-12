import { BadRequestException } from '@nestjs/common';

import { ConflictError, ForbiddenError, ServiceUnavailableError, TooManyRequestsError, UnauthorizedError } from '@lib/shared';

import type { PasswordService } from './password.service';
import { RegistrationService } from './registration.service';
import type { RevocationBumper } from './revocation-bumper';
import type { TokenService } from './token.service';
import type { IdentityOptions } from '../../config/identity.options';
import type { IIdentityRepository, NewBuyer, RegisterOutcome, ResendInput, UserRecord } from '../../domain/repositories/identity.repository.interface';
import { hashVerificationToken } from '../../domain/verification-token';

const NOW = new Date('2026-01-10T00:00:00Z');
const DEVICE = { userAgent: 'jest', ip: '203.0.113.9' };
const DTO = { email: '  New@Example.COM ', password: 'Passw0rdOK', fullName: 'New Buyer', accountType: 'B2C' as const };
const OPTIONS = { registerGlobalPerMinute: 120 } as IdentityOptions;

const account = (over: Partial<UserRecord> = {}): UserRecord => ({
  id: 'existing-1',
  email: 'new@example.com',
  fullName: 'Old Name',
  roles: ['BUYER'],
  emailVerified: false,
  accountType: 'B2C',
  passwordHash: '$argon2id$old',
  status: 'ACTIVE',
  ...over,
});

interface Over {
  existing?: UserRecord | null;
  outcomes?: RegisterOutcome[];
  resend?: { kind: string };
  verify?: { kind: string };
  limiter?: (key: string) => Promise<unknown>;
  iatError?: Error;
  byId?: UserRecord | null;
}

function build(over: Over = {}) {
  const outcomes = [...(over.outcomes ?? [{ kind: 'CREATED' }])];
  const repository = {
    findUserByEmail: jest.fn().mockResolvedValue(over.existing ?? null),
    findUserById: jest.fn().mockResolvedValue(over.byId === undefined ? account() : over.byId),
    registerBuyer: jest.fn().mockImplementation(() => Promise.resolve(outcomes.shift() ?? { kind: 'CONFLICT' })),
    verifyEmail: jest.fn().mockResolvedValue(over.verify ?? { kind: 'VERIFIED', userId: 'u1' }),
    resendVerification: jest.fn().mockResolvedValue(over.resend ?? { kind: 'QUEUED' }),
  };
  const calls: string[] = [];
  const passwords = { hash: jest.fn().mockImplementation(() => { calls.push('hash'); return Promise.resolve('$argon2id$hashed'); }) };
  const tokens = {
    nextIssuedAt: jest.fn().mockImplementation(() => (over.iatError ? Promise.reject(over.iatError) : Promise.resolve(1000))),
    signAccessToken: jest.fn().mockResolvedValue('access.jwt'),
    issueRefreshToken: jest.fn().mockReturnValue({ token: 'b'.repeat(64), hash: 'sessionhash', expiresAt: new Date('2026-01-17T00:00:00Z') }),
  };
  const limiter = { consume: jest.fn().mockImplementation((key: string) => (over.limiter ? over.limiter(key) : Promise.resolve({ allowed: true, limit: 3, remaining: 2, retryAfterSeconds: 3600 }))) };
  const bumper = { bump: jest.fn().mockResolvedValue(true) };
  repository.findUserByEmail.mockImplementation(() => { calls.push('lookup'); return Promise.resolve(over.existing ?? null); });
  const service = new RegistrationService(
    repository as unknown as IIdentityRepository,
    passwords as unknown as PasswordService,
    tokens as unknown as TokenService,
    limiter as never,
    () => NOW,
    OPTIONS,
    bumper as unknown as RevocationBumper,
  );
  return { service, repository, passwords, tokens, limiter, bumper, calls };
}

describe('RegistrationService.register', () => {
  it('should hash with argon2id, store only the token hash, write the BUYER event in the same call and return the session', async () => {
    const { service, repository, passwords, tokens, bumper } = build();

    const session = await service.register(DTO, DEVICE);

    expect(passwords.hash).toHaveBeenCalledWith('Passw0rdOK');
    const input = repository.registerBuyer.mock.calls[0]![0] as NewBuyer;
    expect(input).toMatchObject({ email: 'new@example.com', fullName: 'New Buyer', accountType: 'B2C', passwordHash: '$argon2id$hashed' });
    expect(input.verificationExpiresAt.getTime() - NOW.getTime()).toBe(24 * 3600 * 1000);
    expect(input.event.payload.verification_token).toMatch(/^[0-9a-f]{64}$/);
    expect(input.verificationTokenHash).toBe(hashVerificationToken(input.event.payload.verification_token));
    expect(input.verificationTokenHash).not.toBe(input.event.payload.verification_token);
    expect(input.event).toMatchObject({ topic: 'auth.email_verification_requested', aggregateId: input.id, payload: { portal: 'BUYER', email: 'new@example.com', full_name: 'New Buyer', user_id: input.id } });
    expect(input.session).toMatchObject({ tokenHash: 'sessionhash', deviceMetadata: { userAgent: 'jest', ip: '203.0.113.9' } });
    expect(tokens.signAccessToken).toHaveBeenCalledWith({ id: input.id, roles: ['BUYER'], emailVerified: false, accountType: 'B2C' }, null, 1000);
    expect(bumper.bump).not.toHaveBeenCalled();
    expect(session).toEqual({
      body: { accessToken: 'access.jwt', user: { id: input.id, email: 'new@example.com', fullName: 'New Buyer', roles: ['BUYER'], emailVerified: false, accountType: 'B2C' } },
      refreshToken: 'b'.repeat(64),
    });
  });

  it('should hash BEFORE it looks the address up, so the 409 path pays the same cost as a success', async () => {
    const { service, calls } = build({ existing: account({ emailVerified: true }) });

    await expect(service.register(DTO, DEVICE)).rejects.toMatchObject({ message: 'Email already registered' });

    expect(calls).toEqual(['hash', 'lookup']);
  });

  it('should REPLACE an unverified password-only buyer: reuse its id, write the new account and bump auth:revoke_before', async () => {
    const { service, repository, bumper } = build({ existing: account(), outcomes: [{ kind: 'REPLACED' }] });

    const session = await service.register(DTO, DEVICE);

    const input = repository.registerBuyer.mock.calls[0]![0] as NewBuyer;
    expect(input.id).toBe('existing-1');
    expect(session.body.user.id).toBe('existing-1');
    expect(bumper.bump).toHaveBeenCalledWith('existing-1');
  });

  it.each([
    ['a verified account', account({ emailVerified: true })],
    ['an OAuth-only account (no password)', account({ passwordHash: null })],
    ['a seller account', account({ roles: ['SELLER'] })],
    ['a dual-role account', account({ roles: ['BUYER', 'SELLER'] })],
    ['a suspended account', account({ status: 'SUSPENDED' })],
  ])('should answer 409 and write nothing for %s', async (_label, existing) => {
    const { service, repository, bumper } = build({ existing });

    await expect(service.register(DTO, DEVICE)).rejects.toMatchObject({ message: 'Email already registered' });
    await expect(service.register(DTO, DEVICE)).rejects.toBeInstanceOf(ConflictError);
    expect(repository.registerBuyer).not.toHaveBeenCalled();
    expect(bumper.bump).not.toHaveBeenCalled();
  });

  it('should answer the same 409 when the repository finds the address held (a race, or a changed account)', async () => {
    const { service, bumper } = build({ outcomes: [{ kind: 'CONFLICT' }] });

    await expect(service.register(DTO, DEVICE)).rejects.toMatchObject({ message: 'Email already registered' });
    expect(bumper.bump).not.toHaveBeenCalled();
  });

  it('should re-read and decide again on RETRY, once, then succeed', async () => {
    const { service, repository } = build({ outcomes: [{ kind: 'RETRY' }, { kind: 'CREATED' }] });

    await service.register(DTO, DEVICE);

    expect(repository.findUserByEmail).toHaveBeenCalledTimes(2);
    expect(repository.registerBuyer).toHaveBeenCalledTimes(2);
  });

  it('should give up with the 409 after three RETRYs rather than loop', async () => {
    const { service, repository } = build({ outcomes: [{ kind: 'RETRY' }, { kind: 'RETRY' }, { kind: 'RETRY' }] });

    await expect(service.register(DTO, DEVICE)).rejects.toBeInstanceOf(ConflictError);
    expect(repository.registerBuyer).toHaveBeenCalledTimes(3);
  });

  it('should count the global and the per-address (hashed) registration limits before hashing', async () => {
    const { service, limiter, passwords } = build();

    await service.register(DTO, DEVICE);

    const keys = limiter.consume.mock.calls.map((c) => c[0] as string);
    expect(keys[0]).toBe('rl:auth-register:global');
    expect(keys[1]).toMatch(/^rl:auth-register:email:[0-9a-f]{64}$/);
    expect(keys[1]).not.toContain('example');
    expect(limiter.consume.mock.calls[1]!.slice(1)).toEqual([3, 3600]);
    expect(passwords.hash).toHaveBeenCalledTimes(1);
  });

  it('should answer 429 with Retry-After and hash nothing when a register limit is spent', async () => {
    const { service, passwords, repository } = build({ limiter: (key) => Promise.resolve({ allowed: !key.includes('email'), limit: 3, remaining: 0, retryAfterSeconds: 99 }) });

    const error = await service.register(DTO, DEVICE).catch((e: TooManyRequestsError) => e);

    expect(error).toBeInstanceOf(TooManyRequestsError);
    expect((error as TooManyRequestsError).retryAfterSeconds).toBe(99);
    expect(passwords.hash).not.toHaveBeenCalled();
    expect(repository.registerBuyer).not.toHaveBeenCalled();
  });

  it('should fail closed with 503 when the limiter cannot be read', async () => {
    const { service, repository } = build({ limiter: () => Promise.reject(new Error('down')) });

    await expect(service.register(DTO, DEVICE)).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(repository.registerBuyer).not.toHaveBeenCalled();
  });

  it('should write nothing when the revocation store cannot be read', async () => {
    const { service, repository } = build({ iatError: new ServiceUnavailableError() });

    await expect(service.register(DTO, DEVICE)).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(repository.registerBuyer).not.toHaveBeenCalled();
  });

  it('should never put the password in the error it throws', async () => {
    const { service } = build({ existing: account({ emailVerified: true }) });

    const error = await service.register(DTO, DEVICE).catch((e: Error) => e);

    expect(JSON.stringify(error)).not.toContain('Passw0rdOK');
  });
});

describe('RegistrationService.verifyEmail', () => {
  const TOKEN = 'a'.repeat(64);

  it('should hash the presented token before it reaches the repository', async () => {
    const { service, repository } = build();

    await service.verifyEmail(TOKEN);

    expect(repository.verifyEmail).toHaveBeenCalledWith(hashVerificationToken(TOKEN), NOW);
    expect(JSON.stringify(repository.verifyEmail.mock.calls)).not.toContain(TOKEN);
  });

  it.each(['', 'short', 'A'.repeat(64)])('should answer 400 for the malformed token %j without a database read', async (token) => {
    const { service, repository } = build();

    await expect(service.verifyEmail(token)).rejects.toBeInstanceOf(BadRequestException);
    expect(repository.verifyEmail).not.toHaveBeenCalled();
  });

  it('should answer the same 400 for an unknown, expired or spent token', async () => {
    const { service } = build({ verify: { kind: 'INVALID' } });

    await expect(service.verifyEmail(TOKEN)).rejects.toMatchObject({ message: 'Invalid or expired token' });
  });

  it('should answer 409 when the account is already verified', async () => {
    const { service } = build({ verify: { kind: 'ALREADY_VERIFIED' } });

    await expect(service.verifyEmail(TOKEN)).rejects.toMatchObject({ message: 'Email already verified' });
  });
});

describe('RegistrationService.resendVerification', () => {
  it('should count 3 per hour per user and 1 per 5 minutes per hashed address before writing, then queue a fresh token', async () => {
    const { service, repository, limiter } = build();

    await service.resendVerification('u1');

    expect(limiter.consume).toHaveBeenNthCalledWith(1, 'rl:auth-resend:user:u1', 3, 3600);
    expect(limiter.consume.mock.calls[1]![0]).toMatch(/^rl:auth-resend:email:[0-9a-f]{64}$/);
    expect(limiter.consume.mock.calls[1]!.slice(1)).toEqual([1, 300]);
    const input = repository.resendVerification.mock.calls[0]![0] as ResendInput;
    expect(input.userId).toBe('u1');
    expect(input.tokenHash).toBe(hashVerificationToken(input.rawToken));
    expect(input.expiresAt.getTime() - NOW.getTime()).toBe(24 * 3600 * 1000);
  });

  it.each([
    ['the per-user hourly budget', 'user'],
    ['the per-address 5 minute budget', 'email'],
  ])('should answer 429 with Retry-After and queue nothing once %s is spent', async (_label, which) => {
    const { service, repository } = build({ limiter: (key) => Promise.resolve({ allowed: !key.includes(`:${which}:`), limit: 1, remaining: 0, retryAfterSeconds: 1234 }) });

    const error = await service.resendVerification('u1').catch((e: TooManyRequestsError) => e);

    expect(error).toBeInstanceOf(TooManyRequestsError);
    expect((error as TooManyRequestsError).retryAfterSeconds).toBe(1234);
    expect(repository.resendVerification).not.toHaveBeenCalled();
  });

  it('should fail closed with 503 when Redis cannot be read', async () => {
    const { service, repository } = build({ limiter: () => Promise.reject(new Error('down')) });

    await expect(service.resendVerification('u1')).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(repository.resendVerification).not.toHaveBeenCalled();
  });

  it.each([
    ['ALREADY_VERIFIED', ConflictError],
    ['NO_PORTAL', ForbiddenError],
    ['NOT_FOUND', UnauthorizedError],
    ['INACTIVE', UnauthorizedError],
  ])('should map the %s outcome to its error', async (kind, errorClass) => {
    const { service } = build({ resend: { kind } });

    await expect(service.resendVerification('u1')).rejects.toBeInstanceOf(errorClass);
  });
});
