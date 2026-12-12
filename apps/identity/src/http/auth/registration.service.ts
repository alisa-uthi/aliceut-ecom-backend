import { createHash } from 'node:crypto';

import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';

import { RateLimiter } from '@lib/platform/redis';
import { ConflictError, ForbiddenError, ServiceUnavailableError, TooManyRequestsError, UnauthorizedError, uuidv7 } from '@lib/shared';

import type { DeviceMetadata, IssuedSession } from './auth.service';
import type { RegisterDto } from './dto/auth.dto';
import { PasswordService } from './password.service';
import { RevocationBumper } from './revocation-bumper';
import { TokenService } from './token.service';
import {
  IDENTITY_CLOCK,
  IDENTITY_OPTIONS,
  REGISTER_EMAIL_RATE_LIMIT,
  REGISTER_GLOBAL_KEY,
  RESEND_EMAIL_RATE_LIMIT,
  RESEND_USER_RATE_LIMIT,
  type IdentityClock,
  type IdentityOptions,
} from '../../config/identity.options';
import { normalizeEmail } from '../../domain/password-policy';
import { IDENTITY_REPOSITORY, type IIdentityRepository } from '../../domain/repositories/identity.repository.interface';
import { isActive } from '../../domain/user-status';
import { buildVerificationEvent } from '../../domain/verification-event';
import { hashVerificationToken, isWellFormedVerificationToken, issueVerificationToken } from '../../domain/verification-token';

export const EMAIL_TAKEN_MESSAGE = 'Email already registered';
export const INVALID_VERIFICATION_MESSAGE = 'Invalid or expired token';
export const ALREADY_VERIFIED_MESSAGE = 'Email already verified';
const RESEND_LIMIT_MESSAGE = 'Resend limit reached. Try again later.';
const MAX_USER_AGENT_LENGTH = 256;
const MAX_REGISTER_ATTEMPTS = 3;

/** `sha256(lower(trim(email)))`: no address is written to Redis keys. */
const hashEmail = (email: string): string => createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex');

/** api-design/auth.md "Registration", "Email verification" and "Resend verification email". */
@Injectable()
export class RegistrationService {
  private readonly logger = new Logger(RegistrationService.name);

  constructor(
    @Inject(IDENTITY_REPOSITORY) private readonly repository: IIdentityRepository,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly limiter: RateLimiter,
    @Inject(IDENTITY_CLOCK) private readonly clock: IdentityClock,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
    private readonly bumper: RevocationBumper,
  ) {}

  /**
   * Creates the buyer, its single verification token, its first session and the outbox row in ONE transaction, then returns
   * the session (registration opens a session; that is what makes the JWT-guarded resend reachable).
   *
   * An UNVERIFIED local account with the same email is REPLACED (new password, name and type; old token deleted; every old
   * session revoked and `auth:revoke_before` bumped), not refused: nobody has proven they own that address, so whoever typed
   * it first must not be able to squat it, and keep a password into it, against the real owner. A verified, OAuth-linked,
   * suspended or non-buyer account still answers the spec's 409 "Email already registered" (an accepted, documented
   * enumeration surface, bounded by 5 per IP per 15 min and 3 per address per hour).
   *
   * Timing: the password is hashed BEFORE the lookup, so the 409 path pays the same argon2 cost as a success and register's
   * latency does not say whether the address is taken. The hash lane is separate from login's, capped at 1 by default, and a
   * full queue is 503 + Retry-After. Everything that does I/O besides the insert happens before it, so a failure leaves
   * nothing behind. The email is NEVER sent here: only the outbox event.
   */
  async register(dto: RegisterDto, device: DeviceMetadata): Promise<IssuedSession> {
    const email = normalizeEmail(dto.email);
    await this.limit(REGISTER_GLOBAL_KEY, this.options.registerGlobalPerMinute, 60);
    await this.limit(`rl:auth-register:email:${hashEmail(email)}`, REGISTER_EMAIL_RATE_LIMIT.limit, REGISTER_EMAIL_RATE_LIMIT.windowSeconds);
    const passwordHash = await this.passwords.hash(dto.password);
    for (let attempt = 1; attempt <= MAX_REGISTER_ATTEMPTS; attempt += 1) {
      const existing = await this.repository.findUserByEmail(email);
      const replaceable =
        existing !== null && !existing.emailVerified && existing.passwordHash !== null && existing.roles.length === 1 && existing.roles[0] === 'BUYER' && isActive(existing.status);
      if (existing !== null && !replaceable) {
        throw new ConflictError(EMAIL_TAKEN_MESSAGE);
      }
      const now = this.clock();
      const userId = existing?.id ?? uuidv7();
      const verification = issueVerificationToken(now);
      const issuedAt = await this.tokens.nextIssuedAt(userId);
      const accessToken = await this.tokens.signAccessToken({ id: userId, roles: ['BUYER'], emailVerified: false, accountType: dto.accountType }, null, issuedAt);
      const refresh = this.tokens.issueRefreshToken();
      const outcome = await this.repository.registerBuyer({
        id: userId,
        email,
        fullName: dto.fullName,
        accountType: dto.accountType,
        passwordHash,
        verificationTokenHash: verification.hash,
        verificationExpiresAt: verification.expiresAt,
        session: { tokenHash: refresh.hash, expiresAt: refresh.expiresAt, deviceMetadata: { userAgent: device.userAgent.slice(0, MAX_USER_AGENT_LENGTH), ip: device.ip }, now },
        event: buildVerificationEvent({ userId, email, fullName: dto.fullName, rawToken: verification.token, expiresAt: verification.expiresAt, portal: 'BUYER', occurredAt: now }),
        now,
      });
      if (outcome.kind === 'RETRY') {
        continue;
      }
      if (outcome.kind === 'CONFLICT') {
        throw new ConflictError(EMAIL_TAKEN_MESSAGE);
      }
      if (outcome.kind === 'REPLACED') {
        // The replaced account's access tokens (held by whoever registered first) stop passing the guard. Never throws.
        await this.bumper.bump(userId);
      }
      return {
        body: { accessToken, user: { id: userId, email, fullName: dto.fullName, roles: ['BUYER'], emailVerified: false, accountType: dto.accountType } },
        refreshToken: refresh.token,
      };
    }
    throw new ConflictError(EMAIL_TAKEN_MESSAGE);
  }

  /** 400 for an unknown, expired or already-spent token (one answer), 409 when the account is already verified. */
  async verifyEmail(token: string): Promise<void> {
    if (!isWellFormedVerificationToken(token)) {
      throw new BadRequestException(INVALID_VERIFICATION_MESSAGE);
    }
    const outcome = await this.repository.verifyEmail(hashVerificationToken(token), this.clock());
    if (outcome.kind === 'INVALID') {
      throw new BadRequestException(INVALID_VERIFICATION_MESSAGE);
    }
    if (outcome.kind === 'ALREADY_VERIFIED') {
      throw new ConflictError(ALREADY_VERIFIED_MESSAGE);
    }
  }

  /**
   * 3 per hour per authenticated user AND 1 per 5 minutes per address, both counted before anything is written (a 409 spends
   * budget too). The portal, email and full name come from the account row inside the transaction, never from the caller
   * (ADR-0015). The previous token is deleted in the same transaction, so only the newest link ever works; a resend that runs
   * after a verification committed finds the account verified and answers 409 without writing or queueing anything.
   */
  async resendVerification(userId: string): Promise<void> {
    await this.limit(`rl:auth-resend:user:${userId}`, RESEND_USER_RATE_LIMIT.limit, RESEND_USER_RATE_LIMIT.windowSeconds, RESEND_LIMIT_MESSAGE);
    const account = await this.repository.findUserById(userId);
    if (account !== null) {
      await this.limit(`rl:auth-resend:email:${hashEmail(account.email)}`, RESEND_EMAIL_RATE_LIMIT.limit, RESEND_EMAIL_RATE_LIMIT.windowSeconds, RESEND_LIMIT_MESSAGE);
    }
    const now = this.clock();
    const verification = issueVerificationToken(now);
    const outcome = await this.repository.resendVerification({ userId, tokenHash: verification.hash, expiresAt: verification.expiresAt, rawToken: verification.token, now });
    switch (outcome.kind) {
      case 'QUEUED':
        return;
      case 'ALREADY_VERIFIED':
        throw new ConflictError(ALREADY_VERIFIED_MESSAGE);
      case 'NO_PORTAL':
        throw new ForbiddenError('This account has no verification email.');
      case 'NOT_FOUND':
      case 'INACTIVE':
        throw new UnauthorizedError('Invalid or expired token.');
    }
  }

  private async limit(key: string, limit: number, windowSeconds: number, message = 'Too many requests. Try again later.'): Promise<void> {
    let decision;
    try {
      decision = await this.limiter.consume(key, limit, windowSeconds);
    } catch (error) {
      this.logger.error(`Rate limiter unavailable: ${error instanceof Error ? error.name : 'unknown error'}`);
      throw new ServiceUnavailableError('The service is temporarily unavailable.');
    }
    if (!decision.allowed) {
      throw new TooManyRequestsError(message, decision.retryAfterSeconds);
    }
  }
}
