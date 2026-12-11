import { Inject, Injectable, Logger, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { jwtVerify } from 'jose';

import { parseAccessClaims } from './claims-parser';
import { TOKEN_REVOCATION_STORE, type AuthenticatedRequest, type TokenRevocationStore } from './jwt-claims';
import { JWT_CLOCK_TOLERANCE_SECONDS, readJwtSettings, type JwtSettings } from './jwt-secret';
import { SKIP_JWT_AUTH_KEY } from '../decorators/decorators';
import { ServiceUnavailableError, UnauthorizedError } from '../errors/shared-errors';

interface HeaderRequest extends AuthenticatedRequest {
  headers: Record<string, string | string[] | undefined>;
}

const BEARER = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/;

/**
 * Global guard (auth-jwt-design 4.1): HS256 signature and expiry, claim shape, then the Redis revocation check
 * `auth:revoke_before:{sub}`. Routes marked `@SkipJwtAuth()` are PUBLIC and pass untouched, with no `request.user`.
 * Applied once in the composition root, so a route is protected unless it opts out.
 *
 * Failure policy: any token defect, a revoked token included, is the same 401 "Invalid or expired token." (the reason is not a client's business). If the revocation store
 * cannot be read the guard fails CLOSED with 503: letting a revoked token through because Redis is down would defeat
 * the immediate-revocation guarantee this check exists for.
 */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly logger = new Logger(JwtAuthGuard.name);
  private readonly settings: JwtSettings;

  constructor(
    private readonly reflector: Reflector,
    config: ConfigService,
    @Inject(TOKEN_REVOCATION_STORE) private readonly revocations: TokenRevocationStore,
  ) {
    this.settings = readJwtSettings(config);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const skip = this.reflector.getAllAndOverride<boolean | undefined>(SKIP_JWT_AUTH_KEY, [context.getHandler(), context.getClass()]);
    if (skip === true) {
      return true;
    }
    const request = context.switchToHttp().getRequest<HeaderRequest>();
    const header = request.headers['authorization'];
    const match = typeof header === 'string' ? BEARER.exec(header) : null;
    if (match?.[1] === undefined) {
      throw new UnauthorizedError('Authentication required.');
    }

    let claims;
    try {
      const { payload } = await jwtVerify(match[1], this.settings.secret, {
        algorithms: ['HS256'],
        issuer: this.settings.issuer,
        audience: this.settings.audience,
        clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ['sub', 'iat', 'exp'],
      });
      claims = parseAccessClaims(payload);
    } catch {
      throw new UnauthorizedError('Invalid or expired token.');
    }
    // jose does not bound `iat`: a token claiming to be issued in the future is not one this API minted.
    if (claims === null || claims.iat > Math.floor(Date.now() / 1000) + JWT_CLOCK_TOLERANCE_SECONDS) {
      throw new UnauthorizedError('Invalid or expired token.');
    }

    let revokeBefore: number | null;
    try {
      revokeBefore = await this.revocations.getRevokeBefore(claims.sub);
    } catch (error) {
      this.logger.error(`Revocation store unavailable: ${error instanceof Error ? error.name : 'unknown error'}`);
      throw new ServiceUnavailableError('Authentication is temporarily unavailable.');
    }
    // `<=`, not `<`: a token minted in the same second as the bump predates it. Tokens issued after a bump are stamped
    // `revokeBefore + 1` or later (issuedAtAfterRevocation), so they pass.
    if (revokeBefore !== null && claims.iat <= revokeBefore) {
      throw new UnauthorizedError('Invalid or expired token.');
    }
    request.user = claims;
    return true;
  }
}
