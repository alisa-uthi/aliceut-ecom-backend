import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';

import { REDIS_CLIENT } from '../redis/redis.module';

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the window resets. */
  retryAfterSeconds: number;
}

/**
 * Fixed window, atomic in one round trip: INCR, arm the expiry on the first hit (and re-arm if a key ever lost its TTL,
 * so a counter can never become permanent), return the count and the time left.
 */
const WINDOW_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('TTL', KEYS[1])
if count == 1 or ttl < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { count, ttl }
`;

const COMMAND = 'aliceutRateLimitWindow';
type WindowCommand = (key: string, windowSeconds: string) => Promise<[number, number]>;

@Injectable()
export class RateLimiter {
  private readonly run: WindowCommand;

  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {
    // defineCommand sends EVALSHA and falls back to EVAL only on NOSCRIPT, so the script body crosses the wire once.
    redis.defineCommand(COMMAND, { numberOfKeys: 1, lua: WINDOW_SCRIPT });
    this.run = (redis as unknown as Record<string, WindowCommand>)[COMMAND] as WindowCommand;
    this.run = this.run.bind(redis);
  }

  /** Gives one attempt back (a request that failed for a reason that says nothing about the caller, e.g. a 503). Never below zero. */
  async release(key: string): Promise<void> {
    const left = await this.redis.decr(key);
    if (left < 0) {
      await this.redis.incr(key);
    }
  }

  async consume(key: string, limit: number, windowSeconds: number): Promise<RateLimitDecision> {
    const reply = await this.run(key, String(windowSeconds));
    const count = Number(reply[0]);
    const ttl = Math.max(1, Number(reply[1]));
    return { allowed: count <= limit, limit, remaining: Math.max(0, limit - count), retryAfterSeconds: ttl };
  }
}
