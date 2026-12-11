import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';

import { ForbiddenError } from '@lib/shared';

import { IDENTITY_OPTIONS, type IdentityOptions } from '../../config/identity.options';

/**
 * CSRF hardening for the routes that authenticate with the refresh cookie (refresh, logout). SameSite=Strict is the first
 * line; this is the second: when a browser sends an Origin header it must be one of ALLOWED_ORIGINS, otherwise 403. An absent
 * Origin is allowed, because non-browser clients (curl, mobile, server-to-server) do not send one, and a cross-site browser
 * request that reaches a POST always does.
 */
@Injectable()
export class CookieOriginGuard implements CanActivate {
  constructor(@Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions) {}

  canActivate(context: ExecutionContext): boolean {
    const origin = context.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>().headers['origin'];
    if (origin === undefined) {
      return true;
    }
    if (typeof origin !== 'string' || !this.options.allowedOrigins.includes(origin)) {
      throw new ForbiddenError('Origin not allowed.');
    }
    return true;
  }
}
