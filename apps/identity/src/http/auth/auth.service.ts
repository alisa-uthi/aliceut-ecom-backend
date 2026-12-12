import { Inject, Injectable, Logger } from '@nestjs/common';

import { SELLER_CLAIMS_READER, type SellerClaimsReader } from '@lib/contracts';
import { UnauthorizedError } from '@lib/shared';

import type { AuthSessionDto, LoginDto } from './dto/auth.dto';
import { LoginThrottle } from './login-throttle';
import { OAuthStore } from './oauth-store';
import { PasswordService } from './password.service';
import { RevocationBumper } from './revocation-bumper';
import { TokenService } from './token.service';
import { IDENTITY_CLOCK, type IdentityClock } from '../../config/identity.options';
import { AccountSuspendedError, PortalMismatchError } from '../../domain/errors/identity-errors';
import { isWellFormedOAuthCode, isWellFormedVerifier, verifierMatches } from '../../domain/oauth';
import { canEnterPortal } from '../../domain/portal';
import { hashRefreshToken, isWellFormedRefreshToken } from '../../domain/refresh-token';
import { IDENTITY_REPOSITORY, type IIdentityRepository, type SellerStanding, type UserRecord } from '../../domain/repositories/identity.repository.interface';
import { isActive } from '../../domain/user-status';

export interface DeviceMetadata {
  userAgent: string;
  ip: string;
}

/** The session the controller turns into a body and a cookie. `refreshToken` never reaches a body or a log. */
export interface IssuedSession {
  body: AuthSessionDto;
  refreshToken: string;
}

export const INVALID_CREDENTIALS_MESSAGE = 'Invalid credentials';
const INVALID_REFRESH_MESSAGE = 'Invalid refresh token';
export const INVALID_OAUTH_CODE_MESSAGE = 'Invalid or expired authorization code';
const MAX_USER_AGENT_LENGTH = 256;
/** A rotation retried once when the account's roles changed between the pre-read and the lock. */
const MAX_ROTATION_ATTEMPTS = 2;

const toUserDto = (user: UserRecord): AuthSessionDto['user'] => ({
  id: user.id,
  email: user.email,
  fullName: user.fullName,
  roles: user.roles,
  emailVerified: user.emailVerified,
  accountType: user.accountType,
});

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject(IDENTITY_REPOSITORY) private readonly repository: IIdentityRepository,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly throttle: LoginThrottle,
    private readonly bumper: RevocationBumper,
    @Inject(SELLER_CLAIMS_READER) private readonly sellers: SellerClaimsReader,
    @Inject(IDENTITY_CLOCK) private readonly clock: IdentityClock,
    private readonly oauthStore: OAuthStore,
  ) {}

  private metadata(device: DeviceMetadata): Record<string, string> {
    return { userAgent: device.userAgent.slice(0, MAX_USER_AGENT_LENGTH), ip: device.ip };
  }

  /**
   * api-design/auth.md "Login (local)". The per-account and global throttles run first, before any hashing. Check order is
   * the spec's: password (401), then account status (403), then portal role (403). The password is always verified, against
   * a dummy hash when the account is unknown or has no local password, so "no such email" and "wrong password" are the same
   * 401 in body and in timing.
   *
   * Every external read (seller standing, the `iat` decision) happens BEFORE the session row is written, so a failure of
   * either leaves no session behind.
   */
  async login(dto: LoginDto, device: DeviceMetadata): Promise<IssuedSession> {
    await this.throttle.check(dto.email);
    const user = await this.repository.findUserByEmail(dto.email);
    const passwordOk = await this.passwords.verify(user?.passwordHash ?? null, dto.password);
    if (user === null || !passwordOk) {
      throw new UnauthorizedError(INVALID_CREDENTIALS_MESSAGE);
    }
    if (!isActive(user.status)) {
      throw new AccountSuspendedError(user.id, user.status);
    }
    if (!canEnterPortal(user.roles, dto.portal)) {
      throw new PortalMismatchError(user.id, dto.portal);
    }
    // An unverified account signs in: the session is what makes the resend-verification route reachable (auth.md Registration).
    return this.startSession(user, device, user.passwordHash ?? undefined);
  }

  /** Reads every external input first, then writes the session row last, so a failed read leaves no session behind. */
  private async startSession(user: UserRecord, device: DeviceMetadata, verifiedPasswordHash?: string): Promise<IssuedSession> {
    const seller = await this.sellerStanding(user);
    const issuedAt = await this.tokens.nextIssuedAt(user.id);
    const accessToken = await this.tokens.signAccessToken(user, seller, issuedAt);
    const refresh = this.tokens.issueRefreshToken();
    // A PASSWORD login passes the hash it verified (a reset or change committed since: no session). The OAuth exchange has none; both re-check ACTIVE in the same statement.
    const written = await this.repository.createSession({
      userId: user.id,
      tokenHash: refresh.hash,
      expiresAt: refresh.expiresAt,
      deviceMetadata: this.metadata(device),
      now: this.clock(),
      ...(verifiedPasswordHash === undefined ? {} : { expectedPasswordHash: verifiedPasswordHash }),
    });
    if (!written) {
      // A password login that lost to a concurrent suspension still answers as it would have a moment earlier (403, password was right).
      if (verifiedPasswordHash !== undefined) {
        const current = await this.repository.findUserById(user.id);
        if (current !== null && !isActive(current.status)) {
          throw new AccountSuspendedError(current.id, current.status);
        }
      }
      throw new UnauthorizedError(INVALID_CREDENTIALS_MESSAGE);
    }
    return { body: { accessToken, user: toUserDto(user) }, refreshToken: refresh.token };
  }

  /**
   * api-design/auth.md "Exchange OAuth authorization code". GETDEL spends the code before any token exists, so a replay or a
   * concurrent attempt finds nothing. Only THEN is the verifier compared with the challenge stored with the code, in constant
   * time: a wrong verifier has already consumed the code, so someone who stole the code (a log, a Referer, a history entry) but
   * not the verifier gets exactly one attempt and no oracle. The price is that a wrong attempt also burns the legitimate user's
   * code (they sign in again); checking before spending would let a thief probe at will. Unknown, expired, spent, malformed,
   * wrongly-bound and "the account is gone or no longer active" are ONE 401, so none of them tells an attacker whether a
   * guessed code ever existed. This is the only place an OAuth session is issued.
   */
  async exchangeOauthCode(code: string, verifier: string, device: DeviceMetadata): Promise<IssuedSession> {
    if (!isWellFormedOAuthCode(code) || !isWellFormedVerifier(verifier)) {
      throw new UnauthorizedError(INVALID_OAUTH_CODE_MESSAGE);
    }
    const spent = await this.oauthStore.consumeCode(code);
    if (spent === null || !verifierMatches(verifier, spent.challenge)) {
      throw new UnauthorizedError(INVALID_OAUTH_CODE_MESSAGE);
    }
    const user = await this.repository.findUserById(spent.userId);
    if (user === null || !isActive(user.status) || !user.roles.includes('BUYER')) {
      throw new UnauthorizedError(INVALID_OAUTH_CODE_MESSAGE);
    }
    return this.startSession(user, device);
  }

  /**
   * api-design/auth.md "Refresh token" and auth-jwt-design 1.4. Every failure is the same 401. Replaying a rotated token
   * revokes the whole family and bumps the Redis revocation timestamp so in-flight access tokens stop working too.
   *
   * Order, and why: (1) non-locking owner lookup, (2) seller standing and the `iat` decision, both outside any transaction,
   * (3) one transaction that holds one connection and verifies the locked row still belongs to the owner and the roles
   * still match what (2) was based on, (4) signing, which does no I/O. A failure in (2) therefore cannot strand a rotated
   * session whose new refresh token the client never received.
   */
  async refresh(presented: string | undefined, device: DeviceMetadata): Promise<IssuedSession> {
    if (presented === undefined || !isWellFormedRefreshToken(presented)) {
      throw new UnauthorizedError(INVALID_REFRESH_MESSAGE);
    }
    const presentedHash = hashRefreshToken(presented);
    for (let attempt = 1; attempt <= MAX_ROTATION_ATTEMPTS; attempt += 1) {
      const ownerId = await this.repository.findSessionOwner(presentedHash);
      if (ownerId === null) {
        throw new UnauthorizedError(INVALID_REFRESH_MESSAGE);
      }
      const owner = await this.repository.findUserById(ownerId);
      const seller = owner === null || !isActive(owner.status) ? null : await this.sellerStanding(owner);
      const issuedAt = await this.tokens.nextIssuedAt(ownerId);
      const next = this.tokens.issueRefreshToken();
      const outcome = await this.repository.rotateSession({
        presentedHash,
        expectedUserId: ownerId,
        expectedRoles: owner?.roles ?? [],
        newHash: next.hash,
        newExpiresAt: next.expiresAt,
        deviceMetadata: this.metadata(device),
        now: this.clock(),
      });
      switch (outcome.kind) {
        case 'ROTATED':
          return { body: { accessToken: await this.tokens.signAccessToken(outcome.user, seller, issuedAt), user: toUserDto(outcome.user) }, refreshToken: next.token };
        case 'STALE':
          continue;
        case 'REUSED':
          this.logger.warn(`Refresh token reuse detected; session family revoked for user ${outcome.userId}`);
          await this.bumper.bump(outcome.userId);
          throw new UnauthorizedError(INVALID_REFRESH_MESSAGE);
        case 'USER_INACTIVE':
          await this.bumper.bump(outcome.userId);
          throw new UnauthorizedError(INVALID_REFRESH_MESSAGE);
        case 'EXPIRED':
          throw new UnauthorizedError('Token expired');
        case 'NOT_FOUND':
          throw new UnauthorizedError(INVALID_REFRESH_MESSAGE);
      }
    }
    throw new UnauthorizedError(INVALID_REFRESH_MESSAGE);
  }

  /**
   * Authenticated by the refresh cookie alone, so it works with an expired access token. Idempotent: an absent, malformed,
   * unknown or already-revoked token is a successful no-op (204). Does not bump `auth:revoke_before`: logging out one
   * device must not invalidate the access tokens of the user's other devices.
   */
  async logout(presented: string | undefined): Promise<void> {
    if (presented === undefined || !isWellFormedRefreshToken(presented)) {
      return;
    }
    await this.repository.revokeSessionByHash(hashRefreshToken(presented), this.clock());
  }

  /** Revokes every session, then bumps `auth:revoke_before` so access tokens already issued stop passing the guard. */
  async logoutAll(userId: string): Promise<{ sessionsRevoked: number }> {
    const sessionsRevoked = await this.repository.revokeAllSessions(userId, this.clock());
    await this.bumper.bump(userId);
    return { sessionsRevoked };
  }

  private async sellerStanding(user: UserRecord): Promise<SellerStanding | null> {
    return user.roles.includes('SELLER') ? this.sellers.findByUserId(user.id) : null;
  }
}
