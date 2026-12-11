import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';

import { REVOKE_BEFORE_TTL_SECONDS, revokeBeforeKey, type TokenRevocationStore, type TokenRevoker } from '@lib/shared';

import { REDIS_CLIENT } from '../redis/redis.module';

/** `auth:revoke_before:{userId}` (auth-jwt-design 10): one key per revocation event, 960 s TTL, no per-token list. */
@Injectable()
export class RedisTokenRevocationStore implements TokenRevocationStore, TokenRevoker {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async getRevokeBefore(userId: string): Promise<number | null> {
    const raw = await this.redis.get(revokeBeforeKey(userId));
    if (raw === null) {
      return null;
    }
    const seconds = Number(raw);
    // A value that is not a number cannot be compared; refusing every token is the safe reading of a corrupt key.
    return Number.isFinite(seconds) ? seconds : Number.MAX_SAFE_INTEGER;
  }

  async revokeBefore(userId: string, unixSeconds: number = Math.floor(Date.now() / 1000)): Promise<void> {
    await this.redis.set(revokeBeforeKey(userId), String(unixSeconds), 'EX', REVOKE_BEFORE_TTL_SECONDS);
  }
}
