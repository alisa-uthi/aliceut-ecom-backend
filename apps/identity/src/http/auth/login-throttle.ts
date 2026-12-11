import { createHash } from 'node:crypto';

import { Inject, Injectable } from '@nestjs/common';

import { RateLimiter } from '@lib/platform/redis';
import { ServiceUnavailableError, TooManyRequestsError } from '@lib/shared';

import { IDENTITY_OPTIONS, LOGIN_ACCOUNT_RATE_LIMIT, type IdentityOptions } from '../../config/identity.options';

/** `rl:auth-login:acct:{sha256(lower(trim(email)))}`: the address is hashed so no PII is written to Redis keys. */
export const accountKey = (email: string): string => `rl:auth-login:acct:${createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest('hex')}`;
export const GLOBAL_LOGIN_KEY = 'rl:auth-login:global';

/**
 * The login limits that need the request body, so they run in the handler: after the per-IP guard and body validation, and
 * before any password hashing. The account counter applies whether or not the account exists (one generic 429 either way,
 * so it reveals nothing). Redis down: fails closed, like the guard.
 *
 * Trade-off, recorded in api-design/auth.md: this is not an account lockout (it expires with its window and is the same
 * 10 per 15 min as the IP budget), but a caller who knows an email can use up that account's budget for the window.
 */
@Injectable()
export class LoginThrottle {
  constructor(
    private readonly limiter: RateLimiter,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
  ) {}

  async check(email: string): Promise<void> {
    let results;
    try {
      results = [
        await this.limiter.consume(GLOBAL_LOGIN_KEY, this.options.loginGlobalPerMinute, 60),
        await this.limiter.consume(accountKey(email), LOGIN_ACCOUNT_RATE_LIMIT.limit, LOGIN_ACCOUNT_RATE_LIMIT.windowSeconds),
      ];
    } catch {
      throw new ServiceUnavailableError('The service is temporarily unavailable.');
    }
    const blocked = results.find((r) => !r.allowed);
    if (blocked !== undefined) {
      throw new TooManyRequestsError('Too many requests. Try again later.', blocked.retryAfterSeconds);
    }
  }
}
