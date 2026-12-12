import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { ServiceUnavailableError, TooManyRequestsError } from '@lib/shared';

import { clientKey } from './client-key';
import { RATE_LIMIT_KEY, RateLimit, RateLimitGuard } from './rate-limit.guard';
import { RateLimiter } from './rate-limiter';

class Routes {
  @RateLimit({ name: 'login', limit: 2, windowSeconds: 60 })
  limited(): void {
    return undefined;
  }

  unlimited(): void {
    return undefined;
  }
}

function http(handler: 'limited' | 'unlimited', ip = '203.0.113.9'): { context: ExecutionContext; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  const fn = Routes.prototype[handler].bind(Routes.prototype);
  Object.defineProperty(fn, 'name', { value: handler });
  const real = Routes.prototype[handler];
  const context = {
    switchToHttp: () => ({ getRequest: () => ({ ip }), getResponse: () => ({ setHeader: (k: string, v: string) => (headers[k] = v) }) }),
    getHandler: () => real,
    getClass: () => Routes,
  } as unknown as ExecutionContext;
  return { context, headers };
}

describe('RateLimitGuard', () => {
  it('should store the policy as route metadata', () => {
    expect(Reflect.getMetadata(RATE_LIMIT_KEY, Routes.prototype.limited)).toEqual({ name: 'login', limit: 2, windowSeconds: 60 });
  });

  it('should ignore a route without a policy', async () => {
    const limiter = { consume: jest.fn() } as unknown as RateLimiter;

    await expect(new RateLimitGuard(new Reflector(), limiter).canActivate(http('unlimited').context)).resolves.toBe(true);
    expect(limiter.consume).not.toHaveBeenCalled();
  });

  it('should count per policy name and client IP and set the rate limit headers', async () => {
    const consume = jest.fn().mockResolvedValue({ allowed: true, limit: 2, remaining: 1, retryAfterSeconds: 55 });
    const { context, headers } = http('limited');

    await expect(new RateLimitGuard(new Reflector(), { consume } as unknown as RateLimiter).canActivate(context)).resolves.toBe(true);
    expect(consume).toHaveBeenCalledWith('rl:login:203.0.113.9', 2, 60);
    expect(headers).toEqual({ 'X-RateLimit-Limit': '2', 'X-RateLimit-Remaining': '1' });
  });

  it('should answer 429 with Retry-After once the limit is exceeded', async () => {
    const consume = jest.fn().mockResolvedValue({ allowed: false, limit: 2, remaining: 0, retryAfterSeconds: 41 });
    const { context, headers } = http('limited');

    const error = await new RateLimitGuard(new Reflector(), { consume } as unknown as RateLimiter).canActivate(context).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TooManyRequestsError);
    expect(headers['Retry-After']).toBe('41');
    expect(headers['X-RateLimit-Remaining']).toBe('0');
  });

  it('should fail closed with 503 when Redis cannot be read', async () => {
    const consume = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(new RateLimitGuard(new Reflector(), { consume } as unknown as RateLimiter).canActivate(http('limited').context)).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('RateLimiter', () => {
  it('should register the script once with defineCommand (EVALSHA), never call EVAL, and allow up to the limit', async () => {
    const counts = [1, 2, 3];
    const script = jest.fn().mockImplementation(() => Promise.resolve([counts.shift(), 600]));
    const redis: Record<string, unknown> & { defineCommand: jest.Mock; eval: jest.Mock } = {
      defineCommand: jest.fn((name: string) => (redis[name] = script)),
      eval: jest.fn(),
    };
    const limiter = new RateLimiter(redis as never);

    const decisions = [await limiter.consume('k', 2, 900), await limiter.consume('k', 2, 900), await limiter.consume('k', 2, 900)];

    expect(decisions.map((d) => d.allowed)).toEqual([true, true, false]);
    expect(decisions.map((d) => d.remaining)).toEqual([1, 0, 0]);
    expect(decisions[2]?.retryAfterSeconds).toBe(600);
    expect(redis.defineCommand).toHaveBeenCalledTimes(1);
    expect(redis.defineCommand).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ numberOfKeys: 1, lua: expect.stringContaining('INCR') }));
    expect(script).toHaveBeenCalledWith('k', '900');
    expect(redis.eval).not.toHaveBeenCalled();
  });
});

describe('RateLimiter.release', () => {
  const build = (decr: number): { limiter: RateLimiter; redis: { decr: jest.Mock; incr: jest.Mock } } => {
    const redis: Record<string, unknown> & { decr: jest.Mock; incr: jest.Mock } = { defineCommand: jest.fn((name: string) => (redis[name] = jest.fn())), decr: jest.fn().mockResolvedValue(decr), incr: jest.fn().mockResolvedValue(1) };
    return { limiter: new RateLimiter(redis as never), redis };
  };

  it('should give one attempt back', async () => {
    const { limiter, redis } = build(2);

    await limiter.release('k');

    expect(redis.decr).toHaveBeenCalledWith('k');
    expect(redis.incr).not.toHaveBeenCalled();
  });

  it('should never take a counter below zero', async () => {
    const { limiter, redis } = build(-1);

    await limiter.release('k');

    expect(redis.incr).toHaveBeenCalledWith('k');
  });
});

describe('clientKey', () => {
  it('should use an IPv4 address as is and the unknown bucket for nothing', () => {
    expect(clientKey('203.0.113.9')).toBe('203.0.113.9');
    expect(clientKey(undefined)).toBe('unknown');
    expect(clientKey('')).toBe('unknown');
    expect(clientKey('not an ip')).toBe('unknown');
  });

  it('should key every address of one IPv6 /64 the same, and different /64s differently', () => {
    const a = clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(clientKey('2001:db8:1:2::1')).toBe(a);
    expect(clientKey('2001:0db8:0001:0002:ffff:ffff:ffff:ffff')).toBe(a);
    expect(clientKey('2001:db8:1:3::1')).not.toBe(a);
    expect(a).toBe('2001:db8:1:2::/64');
  });

  it('should key an IPv4-mapped IPv6 address as its IPv4 address and drop a zone id', () => {
    expect(clientKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(clientKey('fe80::1%eth0')).toBe(clientKey('fe80::2'));
  });
});
