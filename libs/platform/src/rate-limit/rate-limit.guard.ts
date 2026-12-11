import { applyDecorators, Injectable, Logger, SetMetadata, UseGuards, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

import { ServiceUnavailableError, TooManyRequestsError } from '@lib/shared';

import { clientKey } from './client-key';
import { RateLimiter } from './rate-limiter';

export const RATE_LIMIT_KEY = 'aliceut:rate-limit';

export interface RateLimitPolicy {
  /** Counter namespace: a route's budget never leaks into another route's. */
  name: string;
  limit: number;
  windowSeconds: number;
}

/**
 * Per-IP throttle (auth-jwt-design 5), method or class level; the method wins over the class. Sets `X-RateLimit-Limit`
 * and `X-RateLimit-Remaining` on every response and `Retry-After` on the 429.
 */
export const RateLimit = (policy: RateLimitPolicy): MethodDecorator & ClassDecorator =>
  applyDecorators(SetMetadata(RATE_LIMIT_KEY, policy), UseGuards(RateLimitGuard));

/**
 * Fails CLOSED when Redis cannot be read: a throttle that silently turns off while Redis is down is a brute-force
 * window an attacker can open on demand. The authenticated routes already depend on the same Redis (revocation check).
 * The client is `request.ip` (IPv6 reduced to its /64, see clientKey). Behind a proxy the deployment sets TRUST_PROXY, otherwise
 * every caller shares the proxy's address; with it unset a spoofed X-Forwarded-For is ignored.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: RateLimiter,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const policy = this.reflector.getAllAndOverride<RateLimitPolicy | undefined>(RATE_LIMIT_KEY, [context.getHandler(), context.getClass()]);
    if (policy === undefined) {
      return true;
    }
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const client = clientKey(request.ip);

    let decision;
    try {
      decision = await this.limiter.consume(`rl:${policy.name}:${client}`, policy.limit, policy.windowSeconds);
    } catch (error) {
      this.logger.error(`Rate limiter unavailable: ${error instanceof Error ? error.name : 'unknown error'}`);
      throw new ServiceUnavailableError('The service is temporarily unavailable.');
    }
    response.setHeader('X-RateLimit-Limit', String(decision.limit));
    response.setHeader('X-RateLimit-Remaining', String(decision.remaining));
    if (!decision.allowed) {
      response.setHeader('Retry-After', String(decision.retryAfterSeconds));
      throw new TooManyRequestsError('Too many requests. Try again later.', decision.retryAfterSeconds);
    }
    return true;
  }
}
