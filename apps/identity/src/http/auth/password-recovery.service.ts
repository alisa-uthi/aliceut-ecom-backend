import { createHash } from 'node:crypto';

import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';

import { RateLimiter } from '@lib/platform/redis';
import { ServiceBusyError, ServiceUnavailableError, TooManyRequestsError, UnauthorizedError } from '@lib/shared';

import type { ChangePasswordDto, ForgotPasswordDto, ResetPasswordDto } from './dto/auth.dto';
import { PasswordService } from './password.service';
import { RevocationBumper } from './revocation-bumper';
import {
  CHANGE_PASSWORD_REFUSED_MESSAGE,
  CHANGE_PASSWORD_USER_RATE_LIMIT,
  FORGOT_EMAIL_RATE_LIMIT,
  FORGOT_GLOBAL_KEY,
  IDENTITY_CLOCK,
  IDENTITY_OPTIONS,
  RECOVERY_REVOCATION_RETRY,
  RESET_TOKEN_RATE_LIMIT,
  type IdentityClock,
  type IdentityOptions,
} from '../../config/identity.options';
import { hashResetToken, isWellFormedResetToken, issueResetToken } from '../../domain/password-event';
import { normalizeEmail } from '../../domain/password-policy';
import { hashRefreshToken, isWellFormedRefreshToken } from '../../domain/refresh-token';
import { IDENTITY_REPOSITORY, type IIdentityRepository } from '../../domain/repositories/identity.repository.interface';
import { isActive } from '../../domain/user-status';

export const FORGOT_PASSWORD_MESSAGE = 'If the email exists, a reset link has been sent';
export const RESET_PASSWORD_MESSAGE = 'Password updated. All sessions revoked.';
export const CHANGE_PASSWORD_MESSAGE = 'Password changed. All other sessions revoked.';
/** One answer for an unknown, expired, spent, wrong-portal or ineligible-account token (api-design/auth.md "Reset password"). */
export const INVALID_RESET_MESSAGE = 'Invalid or expired token';
export const WRONG_CURRENT_PASSWORD_MESSAGE = CHANGE_PASSWORD_REFUSED_MESSAGE;
export const MISSING_SESSION_COOKIE_MESSAGE = 'Session cookie missing — sign in again';

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** api-design/auth.md "Forgot password", "Reset password" and "Change password (authenticated)". */
@Injectable()
export class PasswordRecoveryService {
  private readonly logger = new Logger(PasswordRecoveryService.name);

  constructor(
    @Inject(IDENTITY_REPOSITORY) private readonly repository: IIdentityRepository,
    private readonly passwords: PasswordService,
    private readonly limiter: RateLimiter,
    private readonly bumper: RevocationBumper,
    @Inject(IDENTITY_CLOCK) private readonly clock: IdentityClock,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
  ) {}

  /**
   * Enumeration-safe: the global and per-address budgets are spent for every address, known or not, a token is generated and
   * hashed for every request, the repository runs the same statements whatever the account (see requestPasswordReset), and the
   * response is held to a minimum duration. The answer never depends on the account. Nothing is emailed here: only the outbox
   * row, written in the token's transaction. Redis down fails closed (503), for known and unknown addresses alike.
   */
  async forgotPassword(dto: ForgotPasswordDto): Promise<void> {
    const started = Date.now();
    const email = normalizeEmail(dto.email);
    // Per address first: a request refused for its address must not burn the global budget (one victim address cannot starve the rest).
    await this.limit(`rl:auth-forgot:email:${sha256(email)}`, FORGOT_EMAIL_RATE_LIMIT.limit, FORGOT_EMAIL_RATE_LIMIT.windowSeconds);
    await this.limit(FORGOT_GLOBAL_KEY, this.options.forgotGlobalPerMinute, 60);
    const now = this.clock();
    const token = issueResetToken(now);
    await this.repository.requestPasswordReset({ email, portal: dto.portal, tokenHash: token.hash, rawToken: token.token, expiresAt: token.expiresAt, now });
    const remaining = this.options.forgotMinResponseMs - (Date.now() - started);
    if (remaining > 0) {
      await sleep(remaining);
    }
  }

  /**
   * Every failure about the token is the same 400. The 5 per hour budget is keyed on the hash of whatever string was presented
   * (garbage included) and is spent before anything is looked up. The password is hashed only for a token that exists, on the
   * registration lane; a full queue is 503 + Retry-After and the token is NOT spent. The write (token delete, hash, session
   * revocation, outbox row) is one transaction under the per-user lock; afterwards `auth:revoke_before` is bumped so access
   * tokens in flight stop working. No session is issued: the user signs in again.
   */
  async resetPassword(dto: ResetPasswordDto): Promise<void> {
    // Only a well-formed (64 hex) string reaches Redis: garbage cannot create counters. The per-IP guard already bounds it.
    if (!isWellFormedResetToken(dto.token)) {
      throw new BadRequestException(INVALID_RESET_MESSAGE);
    }
    const tokenKey = `rl:auth-reset:token:${sha256(dto.token)}`;
    await this.limit(tokenKey, RESET_TOKEN_RATE_LIMIT.limit, RESET_TOKEN_RATE_LIMIT.windowSeconds);
    const tokenHash = hashResetToken(dto.token);
    const ownerId = await this.repository.findResetTokenOwner(tokenHash, dto.portal, this.clock());
    if (ownerId === null) {
      throw new BadRequestException(INVALID_RESET_MESSAGE);
    }
    let passwordHash: string;
    try {
      passwordHash = await this.passwords.hashForRecovery(dto.newPassword);
    } catch (error) {
      if (error instanceof ServiceBusyError) {
        // A full hash queue says nothing about the caller or the token: give the attempt back so a retry is not punished.
        await this.limiter.release(tokenKey).catch(() => undefined);
      }
      throw error;
    }
    const outcome = await this.repository.resetPassword({ tokenHash, portal: dto.portal, expectedUserId: ownerId, passwordHash, now: this.clock() });
    if (outcome.kind === 'INVALID') {
      throw new BadRequestException(INVALID_RESET_MESSAGE);
    }
    await this.bumper.bump(outcome.userId, RECOVERY_REVOCATION_RETRY);
  }

  /**
   * 10 attempts per user per 15 minutes (the login account budget), spent first. Before ANY password work the cookie must name an
   * ACTIVE, unexpired, unrevoked session of the caller (read-only lookup): otherwise the answer is the same 401 as a wrong password
   * and no argon2 runs, so a bearer-token thief without the HttpOnly cookie cannot use this route as a password-guessing oracle.
   * The current password is then checked on the login lane (a wrong one costs the same as a right one) and the new one hashed on
   * the recovery lane. The update is a compare-and-set on the verified hash inside the transaction (the authoritative check):
   * a reset or change that committed in between is the same 401. Every session but the caller's is revoked there, and
   * `auth:revoke_before` is bumped afterwards (retried for about a second: the password already changed), so every access token issued
   * before now stops passing the guard, the caller's included; its next call is a 401 that the client answers with
   * `POST /auth/refresh`, which the kept session serves. One message for every credential failure.
   */
  async changePassword(userId: string, dto: ChangePasswordDto, refreshCookie: string | undefined): Promise<void> {
    await this.limit(`rl:auth-change-password:user:${userId}`, CHANGE_PASSWORD_USER_RATE_LIMIT.limit, CHANGE_PASSWORD_USER_RATE_LIMIT.windowSeconds);
    if (refreshCookie === undefined || !isWellFormedRefreshToken(refreshCookie)) {
      throw new UnauthorizedError(MISSING_SESSION_COOKIE_MESSAGE);
    }
    const keepSessionHash = hashRefreshToken(refreshCookie);
    const user = await this.repository.findUserById(userId);
    if (user === null || user.passwordHash === null || !isActive(user.status) || !(await this.repository.hasActiveSession(userId, keepSessionHash, this.clock()))) {
      throw new UnauthorizedError(WRONG_CURRENT_PASSWORD_MESSAGE);
    }
    if (!(await this.passwords.verify(user.passwordHash, dto.currentPassword))) {
      throw new UnauthorizedError(WRONG_CURRENT_PASSWORD_MESSAGE);
    }
    const passwordHash = await this.passwords.hashForRecovery(dto.newPassword);
    const outcome = await this.repository.changePassword({ userId, expectedPasswordHash: user.passwordHash, passwordHash, keepSessionHash, now: this.clock() });
    if (outcome.kind !== 'CHANGED') {
      throw new UnauthorizedError(WRONG_CURRENT_PASSWORD_MESSAGE);
    }
    await this.bumper.bump(userId, RECOVERY_REVOCATION_RETRY);
  }

  private async limit(key: string, limit: number, windowSeconds: number): Promise<void> {
    let decision;
    try {
      decision = await this.limiter.consume(key, limit, windowSeconds);
    } catch (error) {
      this.logger.error(`Rate limiter unavailable: ${error instanceof Error ? error.name : 'unknown error'}`);
      throw new ServiceUnavailableError('The service is temporarily unavailable.');
    }
    if (!decision.allowed) {
      throw new TooManyRequestsError('Too many requests. Try again later.', decision.retryAfterSeconds);
    }
  }
}
