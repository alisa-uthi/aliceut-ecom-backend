import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SignJWT } from 'jose';

import {
  issuedAtAfterRevocation,
  readJwtSettings,
  ServiceUnavailableError,
  TOKEN_REVOCATION_STORE,
  type JwtSettings,
  type TokenRevocationStore,
} from '@lib/shared';

import { IDENTITY_CLOCK, IDENTITY_OPTIONS, type IdentityClock, type IdentityOptions } from '../../config/identity.options';
import { buildAccessClaims, type ClaimsSeller, type ClaimsUser } from '../../domain/access-claims';
import { generateRefreshToken, hashRefreshToken } from '../../domain/refresh-token';

export interface IssuedRefreshToken {
  /** Goes into the cookie and nowhere else. */
  token: string;
  hash: string;
  expiresAt: Date;
}

/**
 * Signs the HS256 access token (with iss and aud) and mints opaque refresh tokens. The secret is validated (>= 32 bytes) at
 * construction.
 *
 * `iat` is decided BEFORE any database write, by `nextIssuedAt`, because it needs a Redis read: doing that read after a
 * rotation commits would let a Redis outage strand a rotated session whose new refresh token is never delivered.
 * Signing itself does no I/O.
 */
@Injectable()
export class TokenService {
  private readonly logger = new Logger(TokenService.name);
  private readonly settings: JwtSettings;

  constructor(
    config: ConfigService,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
    @Inject(IDENTITY_CLOCK) private readonly clock: IdentityClock,
    @Inject(TOKEN_REVOCATION_STORE) private readonly revocations: TokenRevocationStore,
  ) {
    this.settings = readJwtSettings(config);
  }

  /**
   * The `iat` for the next access token of this user: the wall clock, or one second after `auth:revoke_before` when a
   * revocation was written in this second or later. The guard rejects `iat <= revoke_before`, so without this a token
   * legitimately issued right after a bump (a re-login after a reuse detection, in the same second) would be rejected.
   * Fails closed with 503 when the store cannot be read: the guard could not check the token either.
   */
  async nextIssuedAt(userId: string): Promise<number> {
    let revokeBefore: number | null;
    try {
      revokeBefore = await this.revocations.getRevokeBefore(userId);
    } catch (error) {
      this.logger.error(`Revocation store unavailable at token issue: ${error instanceof Error ? error.name : 'unknown error'}`);
      throw new ServiceUnavailableError('The service is temporarily unavailable.');
    }
    return issuedAtAfterRevocation(Math.floor(this.clock().getTime() / 1000), revokeBefore);
  }

  async signAccessToken(user: ClaimsUser, seller: ClaimsSeller | null, issuedAt: number): Promise<string> {
    return new SignJWT({ ...buildAccessClaims(user, seller) })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(this.settings.issuer)
      .setAudience(this.settings.audience)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + this.options.accessTtlSeconds)
      .sign(this.settings.secret);
  }

  issueRefreshToken(): IssuedRefreshToken {
    const token = generateRefreshToken();
    return { token, hash: hashRefreshToken(token), expiresAt: new Date(this.clock().getTime() + this.options.refreshTtlSeconds * 1000) };
  }
}
