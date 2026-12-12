import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';

import { REDIS_CLIENT } from '@lib/platform/redis';

import {
  generateOAuthCode,
  isWellFormedChallenge,
  oauthCodeKey,
  OAUTH_CODE_TTL_SECONDS,
  OAUTH_STATE_TTL_SECONDS,
  stateRecordKey,
  type OAuthProvider,
} from '../../domain/oauth';

export interface SpentCode {
  userId: string;
  /** The challenge the SPA committed to when it started the flow; the exchange must present a matching verifier. */
  challenge: string;
}

export interface SpentState {
  provider: OAuthProvider;
  challenge: string;
}

const parse = (raw: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/**
 * Redis side of the OAuth flow. The Redis instance is the one compose runs with `maxmemory-policy noeviction` (BRD 12 #13):
 * an LRU eviction could silently drop a code mid-flow, so nothing here may move to a cache instance. Errors propagate:
 * the callers fail closed.
 */
@Injectable()
export class OAuthStore {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  /** `auth:oauth_code:{code}` -> {userId, challenge} EX 60; the code is returned and never stored anywhere else. */
  async issueCode(userId: string, challenge: string): Promise<string> {
    const code = generateOAuthCode();
    await this.redis.set(oauthCodeKey(code), JSON.stringify({ userId, challenge }), 'EX', OAUTH_CODE_TTL_SECONDS, 'NX');
    return code;
  }

  /**
   * GETDEL: read and delete in one operation, so the code is spent before any token exists and a concurrent replay finds
   * nothing. It is spent whether or not the caller then proves the verifier: a wrong verifier burns the code, so someone
   * who stole the code but not the verifier gets exactly one attempt.
   */
  async consumeCode(code: string): Promise<SpentCode | null> {
    const raw = await this.redis.getdel(oauthCodeKey(code));
    const value = raw === null ? null : parse(raw);
    const userId = value?.['userId'];
    const challenge = value?.['challenge'];
    return typeof userId === 'string' && userId !== '' && isWellFormedChallenge(challenge) ? { userId, challenge } : null;
  }

  /** Single-use record of an issued state nonce. The nonce is hashed in the key; the value names the provider and carries the challenge. */
  async putState(nonce: string, provider: OAuthProvider, challenge: string): Promise<void> {
    await this.redis.set(stateRecordKey(nonce), JSON.stringify({ provider, challenge }), 'EX', OAUTH_STATE_TTL_SECONDS, 'NX');
  }

  async consumeState(nonce: string): Promise<SpentState | null> {
    const raw = await this.redis.getdel(stateRecordKey(nonce));
    const value = raw === null ? null : parse(raw);
    const provider = value?.['provider'];
    const challenge = value?.['challenge'];
    return (provider === 'GOOGLE' || provider === 'FACEBOOK') && isWellFormedChallenge(challenge) ? { provider, challenge } : null;
  }
}
