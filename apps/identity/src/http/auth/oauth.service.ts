import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';

import { ServiceUnavailableError } from '@lib/shared';

import { OAuthStore } from './oauth-store';
import { RevocationBumper } from './revocation-bumper';
import {
  IDENTITY_CLOCK,
  IDENTITY_OPTIONS,
  OAUTH_CONFIG,
  OAUTH_STRATEGY_FACTORY,
  type IdentityClock,
  type IdentityOptions,
  type OAuthConfig,
  type OAuthProviderConfig,
} from '../../config/identity.options';
import {
  generateStateNonce,
  isWellFormedChallenge,
  isWellFormedStateNonce,
  normalizeProfile,
  OAUTH_ERROR,
  oauthStateCookieName,
  OAUTH_STATE_TTL_SECONDS,
  sameNonce,
  signStateCookie,
  verifyStateCookie,
  type OAuthErrorCode,
  type OAuthProfile,
  type OAuthProvider,
} from '../../domain/oauth';
import { IDENTITY_REPOSITORY, type IIdentityRepository } from '../../domain/repositories/identity.repository.interface';
import { issueVerificationToken } from '../../domain/verification-token';

/** What a Passport strategy needs: the `authenticate(req, options)` of passport-strategy. Tests supply a fake with no network. */
export interface OAuthStrategyLike {
  authenticate(req: Request, options?: Record<string, unknown>): void;
}
export type OAuthStrategyFactory = (provider: OAuthProvider, config: OAuthProviderConfig) => OAuthStrategyLike;

/** Where the controller sends the browser, and which state cookie to set or clear. A URL is only ever built from configuration. */
export interface OAuthRedirect {
  location: string;
  setStateCookie?: { name: string; value: string; maxAgeSeconds: number; path: string };
}

const PROVIDER_TIMEOUT_MS = 10_000;
const PLACEHOLDERS = new Set(['', 'change-me', 'changeme']);

type StrategyOutcome = { kind: 'redirect'; url: string } | { kind: 'success'; profile: unknown } | { kind: 'failed' };

/**
 * api-design/auth.md "OAuth - Google / Facebook (buyer only)". Passport.js strategies do the provider protocol (consent URL,
 * code-for-token exchange, profile fetch); this service owns everything that is a security decision: the CSRF state, which
 * profiles may link to which accounts, and where the browser is sent. Passport sessions are not used: the strategies are
 * driven with the same action callbacks passport's own middleware installs, so there is no global passport state.
 *
 * Every destination is `${BUYER_APP_URL}/auth/callback` from configuration; no request value (Host, Referer, a `redirect`
 * parameter) ever reaches a Location header, so there is no open redirect. No token appears in any URL: the callback
 * carries only the one-time code (or an `error` code).
 */
@Injectable()
export class OAuthService {
  private readonly logger = new Logger(OAuthService.name);
  private readonly strategies = new Map<OAuthProvider, OAuthStrategyLike>();
  /** Provider calls in flight right now (consent URL building makes none; the callback makes two). */
  private inflight = 0;

  constructor(
    @Inject(OAUTH_CONFIG) private readonly config: OAuthConfig,
    @Inject(OAUTH_STRATEGY_FACTORY) private readonly createStrategy: OAuthStrategyFactory,
    @Inject(IDENTITY_REPOSITORY) private readonly repository: IIdentityRepository,
    private readonly store: OAuthStore,
    private readonly bumper: RevocationBumper,
    @Inject(IDENTITY_CLOCK) private readonly clock: IdentityClock,
    @Inject(IDENTITY_OPTIONS) private readonly options: IdentityOptions,
  ) {}

  /** The provider's settings, or null when it is not configured (unset or a placeholder) or the buyer redirect target is unusable. */
  private providerConfig(provider: OAuthProvider): OAuthProviderConfig | null {
    const cfg = provider === 'GOOGLE' ? this.config.google : this.config.facebook;
    if (cfg === null || this.config.buyerCallbackUrl === null) {
      return null;
    }
    return [cfg.clientId, cfg.clientSecret, cfg.callbackUrl].some((v) => PLACEHOLDERS.has(v.trim().toLowerCase())) ? null : cfg;
  }

  private strategy(provider: OAuthProvider, cfg: OAuthProviderConfig): OAuthStrategyLike {
    let strategy = this.strategies.get(provider);
    if (strategy === undefined) {
      strategy = this.createStrategy(provider, cfg);
      this.strategies.set(provider, strategy);
    }
    return strategy;
  }

  private failure(error: OAuthErrorCode): OAuthRedirect {
    // buyerCallbackUrl is non-null whenever this is reachable; the fallback keeps the type honest and fails closed.
    return { location: this.target({ error }) };
  }

  private target(params: Record<string, string>): string {
    const base = this.config.buyerCallbackUrl;
    if (base === null) {
      throw new ServiceUnavailableError('Sign-in with this provider is not available.');
    }
    const url = new URL(base);
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
    return url.toString();
  }

  /**
   * `GET /auth/{provider}?code_challenge=...`: mints the state, binds it to this browser with a signed cookie and records it
   * server-side for a single use together with the SPA's code challenge (base64url SHA-256 of a verifier only the SPA holds),
   * then lets the strategy build the consent URL. A missing or malformed challenge, or an unconfigured provider, fails closed
   * with the spec's `oauth_error` redirect (503 when even the buyer redirect target is unusable). No outbound call is made.
   */
  async begin(provider: OAuthProvider, req: Request): Promise<OAuthRedirect> {
    const cfg = this.providerConfig(provider);
    if (cfg === null) {
      this.logger.warn(`OAuth ${provider} requested but not configured`);
      return this.failure(OAUTH_ERROR.ERROR);
    }
    const challenge: unknown = req.query['code_challenge'];
    if (!isWellFormedChallenge(challenge)) {
      return this.failure(OAUTH_ERROR.ERROR);
    }
    try {
      const nonce = generateStateNonce();
      await this.store.putState(nonce, provider, challenge);
      const scope = provider === 'GOOGLE' ? ['openid', 'email', 'profile'] : ['email'];
      const outcome = await this.run(this.strategy(provider, cfg), req, { state: nonce, scope, session: false });
      if (outcome.kind !== 'redirect') {
        return this.failure(OAUTH_ERROR.ERROR);
      }
      const expiresAt = Math.floor(this.clock().getTime() / 1000) + OAUTH_STATE_TTL_SECONDS;
      return {
        location: outcome.url,
        setStateCookie: {
          name: oauthStateCookieName(provider, this.options.secureCookies),
          value: signStateCookie(this.config.stateKey, provider, nonce, expiresAt),
          maxAgeSeconds: OAUTH_STATE_TTL_SECONDS,
          path: this.callbackPath(provider),
        },
      };
    } catch (error) {
      this.logger.warn(`OAuth ${provider} start failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      return this.failure(OAUTH_ERROR.ERROR);
    }
  }

  /** Path of the provider's callback, from the configured callback URL; the state cookie is scoped to it. */
  callbackPath(provider: OAuthProvider): string {
    return (provider === 'GOOGLE' ? this.config.callbackPaths.google : this.config.callbackPaths.facebook) ?? '/';
  }

  /**
   * `GET /auth/{provider}/callback`. The state is validated before anything else happens (before the provider is called and
   * before anything is written): it must match the signed cookie of THIS browser and a single-use server record. Then
   * the strategy exchanges the code and fetches the profile, the profile is normalised, and the account is linked or created.
   *
   * This is a browser mid-redirect, so it NEVER answers with a JSON error: any Postgres, Redis or unexpected failure after the
   * state check is the `?error=oauth_error` redirect, logged by error class only (provider errors can carry tokens).
   */
  async complete(provider: OAuthProvider, req: Request, stateCookie: string | undefined): Promise<OAuthRedirect> {
    try {
      return await this.completeUnsafe(provider, req, stateCookie);
    } catch (error) {
      this.logger.warn(`OAuth ${provider} callback failed: ${error instanceof Error ? error.name : 'unknown error'}`);
      return this.safeFailure(OAUTH_ERROR.ERROR);
    }
  }

  private safeFailure(error: OAuthErrorCode): OAuthRedirect {
    try {
      return this.failure(error);
    } catch {
      // Only reachable when the buyer redirect target is unusable, which the 503 on the start leg already reports.
      throw new ServiceUnavailableError('Sign-in with this provider is not available.');
    }
  }

  private async completeUnsafe(provider: OAuthProvider, req: Request, stateCookie: string | undefined): Promise<OAuthRedirect> {
    const cfg = this.providerConfig(provider);
    if (cfg === null) {
      return this.failure(OAUTH_ERROR.ERROR);
    }
    const cookieNonce = verifyStateCookie(this.config.stateKey, provider, stateCookie, Math.floor(this.clock().getTime() / 1000));
    const queryState: unknown = req.query['state'];
    if (cookieNonce === null || !isWellFormedStateNonce(queryState) || !sameNonce(cookieNonce, queryState)) {
      return this.failure(OAUTH_ERROR.STATE_INVALID);
    }
    const spent = await this.store.consumeState(cookieNonce);
    if (spent === null || spent.provider !== provider) {
      return this.failure(OAUTH_ERROR.STATE_INVALID);
    }
    if (typeof req.query['error'] === 'string') {
      return this.failure(OAUTH_ERROR.ERROR);
    }
    if (this.inflight >= this.options.oauthMaxInflight) {
      this.logger.warn('OAuth provider calls are at the in-flight cap; failing fast');
      return this.failure(OAUTH_ERROR.ERROR);
    }
    this.inflight += 1;
    let outcome: StrategyOutcome;
    try {
      outcome = await this.run(this.strategy(provider, cfg), req, { session: false });
    } finally {
      this.inflight -= 1;
    }
    if (outcome.kind !== 'success') {
      return this.failure(OAUTH_ERROR.ERROR);
    }
    const normalized = normalizeProfile(provider, outcome.profile);
    if (!normalized.ok) {
      return this.failure(normalized.error);
    }
    return this.resolve(normalized.profile, spent.challenge);
  }

  private async resolve(profile: OAuthProfile, challenge: string): Promise<OAuthRedirect> {
    const now = this.clock();
    // Only used when this sign-in creates an account the provider did not vouch for (Facebook): it gets the registration email.
    const verification = issueVerificationToken(now);
    const resolution = await this.repository.resolveOAuthAccount(
      {
        provider: profile.provider,
        subject: profile.subject,
        email: profile.email,
        emailAssertedVerified: profile.emailAssertedVerified,
        name: profile.name,
        verification: { tokenHash: verification.hash, rawToken: verification.token, expiresAt: verification.expiresAt },
      },
      now,
    );
    if (resolution.kind === 'UNLINKABLE') {
      return this.failure(OAUTH_ERROR.ACCOUNT_EXISTS);
    }
    if (resolution.kind === 'INACTIVE') {
      return this.failure(OAUTH_ERROR.ERROR);
    }
    if (resolution.takeover) {
      // An unverified local account was claimed by its provider-verified owner: sessions were revoked in the transaction. If the
      // Redis bump cannot be written, access tokens held by the previous holder would live on, so the sign-in is refused.
      this.logger.warn(`OAuth ${profile.provider} claimed an unverified local account; its sessions were revoked`);
      if (!(await this.bumper.bump(resolution.userId))) {
        this.logger.error(`OAuth ${profile.provider} takeover: auth:revoke_before could not be written for user ${resolution.userId}; sign-in refused`);
        return this.failure(OAUTH_ERROR.ERROR);
      }
    }
    const code = await this.store.issueCode(resolution.userId, challenge);
    return { location: this.target({ code }) };
  }

  /** Runs one strategy action with passport's action callbacks and a hard timeout (the oauth client has none of its own). */
  private run(strategy: OAuthStrategyLike, req: Request, options: Record<string, unknown>): Promise<StrategyOutcome> {
    return new Promise<StrategyOutcome>((resolve) => {
      const timer = setTimeout(() => resolve({ kind: 'failed' }), PROVIDER_TIMEOUT_MS);
      const settle = (outcome: StrategyOutcome): void => {
        clearTimeout(timer);
        resolve(outcome);
      };
      const instance = Object.create(strategy) as OAuthStrategyLike & Record<string, unknown>;
      instance['success'] = (profile: unknown): void => settle({ kind: 'success', profile });
      instance['fail'] = (): void => settle({ kind: 'failed' });
      instance['redirect'] = (url: string): void => settle({ kind: 'redirect', url });
      instance['pass'] = (): void => settle({ kind: 'failed' });
      instance['error'] = (error: unknown): void => {
        // Provider errors can carry response bodies and tokens: log the class only.
        this.logger.warn(`OAuth provider call failed: ${error instanceof Error ? error.name : 'unknown error'}`);
        settle({ kind: 'failed' });
      };
      try {
        instance.authenticate(req, options);
      } catch (error) {
        this.logger.warn(`OAuth strategy threw: ${error instanceof Error ? error.name : 'unknown error'}`);
        settle({ kind: 'failed' });
      }
    });
  }
}
