import { ServiceUnavailableError, TooManyRequestsError } from '@lib/shared';

import { accountKey, GLOBAL_LOGIN_KEY, LoginThrottle } from './login-throttle';
import type { IdentityOptions } from '../../config/identity.options';

const OPTIONS = { loginGlobalPerMinute: 600 } as IdentityOptions;
const ok = { allowed: true, limit: 10, remaining: 9, retryAfterSeconds: 60 };

describe('accountKey', () => {
  it('should hash the trimmed, lower-cased email so no address is written to Redis', () => {
    const key = accountKey('  Consumer@ALICEUT.dev ');

    expect(key).toBe(accountKey('consumer@aliceut.dev'));
    expect(key).toMatch(/^rl:auth-login:acct:[0-9a-f]{64}$/);
    expect(key).not.toContain('consumer');
    expect(key).not.toContain('aliceut');
  });
});

describe('LoginThrottle', () => {
  it('should count the global budget and the account budget, 10 per 15 minutes for the account', async () => {
    const consume = jest.fn().mockResolvedValue(ok);

    await new LoginThrottle({ consume } as never, OPTIONS).check('a@b.co');

    expect(consume).toHaveBeenCalledWith(GLOBAL_LOGIN_KEY, 600, 60);
    expect(consume).toHaveBeenCalledWith(accountKey('a@b.co'), 10, 900);
  });

  it('should answer the same generic 429 with Retry-After when the account budget is spent, known account or not', async () => {
    const consume = jest.fn().mockResolvedValueOnce(ok).mockResolvedValueOnce({ allowed: false, limit: 10, remaining: 0, retryAfterSeconds: 321 });

    const error = await new LoginThrottle({ consume } as never, OPTIONS).check('nobody@b.co').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TooManyRequestsError);
    expect((error as TooManyRequestsError).message).toBe('Too many requests. Try again later.');
    expect((error as TooManyRequestsError).retryAfterSeconds).toBe(321);
  });

  it('should answer 429 when the global budget is spent', async () => {
    const consume = jest.fn().mockResolvedValueOnce({ allowed: false, limit: 600, remaining: 0, retryAfterSeconds: 30 }).mockResolvedValue(ok);

    await expect(new LoginThrottle({ consume } as never, OPTIONS).check('a@b.co')).rejects.toBeInstanceOf(TooManyRequestsError);
  });

  it('should fail closed with 503 when Redis cannot be read', async () => {
    const consume = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(new LoginThrottle({ consume } as never, OPTIONS).check('a@b.co')).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});
