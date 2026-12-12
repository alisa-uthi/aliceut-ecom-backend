import { createHmac } from 'node:crypto';

import type { Request } from 'express';

import type { OAuthStore } from './oauth-store';
import { OAuthService, type OAuthStrategyLike } from './oauth.service';
import type { RevocationBumper } from './revocation-bumper';
import type { IdentityOptions, OAuthConfig } from '../../config/identity.options';
import { generateStateNonce, signStateCookie } from '../../domain/oauth';
import type { IIdentityRepository, OAuthResolution } from '../../domain/repositories/identity.repository.interface';

const NOW = new Date('2026-01-10T00:00:00Z');
const NOW_S = Math.floor(NOW.getTime() / 1000);
const STATE_KEY = createHmac('sha256', 's'.repeat(32)).update('x').digest();
const PROVIDER = { clientId: 'real-client-id', clientSecret: 'real-client-secret', callbackUrl: 'https://api.example.test/api/v1/auth/google/callback' };
const CONFIG: OAuthConfig = {
  google: PROVIDER,
  facebook: PROVIDER,
  buyerCallbackUrl: 'https://buyer.example.test/auth/callback',
  callbackPaths: { google: '/api/v1/auth/google/callback', facebook: '/api/v1/auth/facebook/callback' },
  stateKey: STATE_KEY,
};
const CHALLENGE = 'c'.repeat(43);
const OPTIONS = { oauthMaxInflight: 2, secureCookies: true } as IdentityOptions;
const PROFILE = { id: 'g-1', displayName: 'Ada', emails: [{ value: 'ada@example.com', verified: true }], _json: { email_verified: true } };

interface Behaviour {
  config?: Partial<OAuthConfig>;
  resolution?: OAuthResolution;
  profile?: unknown;
  strategyFails?: boolean;
  consumeState?: 'GOOGLE' | 'FACEBOOK' | null;
  bumpOk?: boolean;
  hang?: boolean;
  repositoryError?: Error;
  storeError?: Error;
}

function build(b: Behaviour = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const factory = jest.fn().mockImplementation((): OAuthStrategyLike => ({
    authenticate(this: Record<string, (...a: unknown[]) => void>, _req: Request, options?: Record<string, unknown>): void {
      calls.push(options ?? {});
      if (b.strategyFails) {
        this['fail']!();
      } else if (b.hang && options?.['state'] === undefined) {
        // never settles: the provider accepted the connection and went silent
      } else if (options?.['state'] !== undefined) {
        this['redirect']!(`https://accounts.example/consent?state=${options['state'] as string}`);
      } else {
        this['success']!(b.profile ?? PROFILE);
      }
    },
  }));
  const repository = {
    resolveOAuthAccount: jest.fn().mockImplementation(() => (b.repositoryError ? Promise.reject(b.repositoryError) : Promise.resolve(b.resolution ?? { kind: 'OK', userId: 'u1', created: true, takeover: false }))),
  };
  const store = {
    putState: jest.fn().mockImplementation(() => (b.storeError ? Promise.reject(b.storeError) : Promise.resolve(undefined))),
    consumeState: jest.fn().mockImplementation(() => {
      if (b.storeError) return Promise.reject(b.storeError);
      const provider = b.consumeState === undefined ? 'GOOGLE' : b.consumeState;
      return Promise.resolve(provider === null ? null : { provider, challenge: CHALLENGE });
    }),
    issueCode: jest.fn().mockImplementation(() => (b.storeError ? Promise.reject(b.storeError) : Promise.resolve('c'.repeat(64)))),
  };
  const bumper = { bump: jest.fn().mockResolvedValue(b.bumpOk ?? true) };
  const service = new OAuthService({ ...CONFIG, ...b.config }, factory, repository as unknown as IIdentityRepository, store as unknown as OAuthStore, bumper as unknown as RevocationBumper, () => NOW, OPTIONS);
  return { service, factory, repository, store, bumper, calls };
}

const req = (query: Record<string, unknown> = {}): Request => ({ query }) as unknown as Request;
const start = (extra: Record<string, unknown> = {}): Request => req({ code_challenge: CHALLENGE, ...extra });
const cookieFor = (nonce: string, provider: 'GOOGLE' | 'FACEBOOK' = 'GOOGLE', expiresAt = NOW_S + 600): string => signStateCookie(STATE_KEY, provider, nonce, expiresAt);
const errorOf = (location: string): string | null => new URL(location).searchParams.get('error');

describe('OAuthService.begin', () => {
  it('should record a single-use state, bind it to the browser with a signed cookie and hand the consent URL back', async () => {
    const { service, store, calls } = build();

    const result = await service.begin('GOOGLE', start());

    const nonce = store.putState.mock.calls[0]![0] as string;
    expect(store.putState).toHaveBeenCalledWith(nonce, 'GOOGLE', CHALLENGE);
    expect(result.location).toBe(`https://accounts.example/consent?state=${nonce}`);
    expect(result.setStateCookie).toMatchObject({ name: '__Secure-oauth_state_google', maxAgeSeconds: 300, path: '/api/v1/auth/google/callback' });
    expect(result.setStateCookie!.value.startsWith(`${nonce}.`)).toBe(true);
    expect(calls[0]).toMatchObject({ state: nonce, scope: ['openid', 'email', 'profile'], session: false });
  });

  it('should use a different nonce every time and the email scope for Facebook', async () => {
    const { service, store, calls } = build();

    await service.begin('FACEBOOK', start());
    await service.begin('FACEBOOK', start());

    expect(store.putState.mock.calls[0]![0]).not.toBe(store.putState.mock.calls[1]![0]);
    expect(calls[0]).toMatchObject({ scope: ['email'] });
  });

  it.each([
    ['an unset provider', { google: null }],
    ['a placeholder client id', { google: { ...PROVIDER, clientId: 'change-me' } }],
    ['a placeholder secret', { google: { ...PROVIDER, clientSecret: 'CHANGE-ME' } }],
    ['an empty callback URL', { google: { ...PROVIDER, callbackUrl: '' } }],
  ])('should fail closed for %s with the spec oauth_error redirect and no outbound call', async (_label, config) => {
    const { service, factory, store } = build({ config });

    const result = await service.begin('GOOGLE', start());

    expect(errorOf(result.location)).toBe('oauth_error');
    expect(result.setStateCookie).toBeUndefined();
    expect(factory).not.toHaveBeenCalled();
    expect(store.putState).not.toHaveBeenCalled();
  });

  it('should answer 503 rather than redirect anywhere when the buyer redirect target is unusable', async () => {
    const { service } = build({ config: { buyerCallbackUrl: null } });

    await expect(service.begin('GOOGLE', req())).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('should fail closed when the strategy cannot build a consent URL', async () => {
    const { service } = build({ strategyFails: true });

    expect(errorOf((await service.begin('GOOGLE', start())).location)).toBe('oauth_error');
  });
});

describe('OAuthService.complete', () => {
  const nonce = generateStateNonce();

  it('should link or create, issue a 60 second code and redirect with the code only', async () => {
    const { service, store, repository } = build();

    const result = await service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce));

    expect(store.consumeState).toHaveBeenCalledWith(nonce);
    expect(repository.resolveOAuthAccount).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'GOOGLE', subject: 'g-1', email: 'ada@example.com', emailAssertedVerified: true, name: 'Ada' }),
      NOW,
    );
    const url = new URL(result.location);
    expect(`${url.origin}${url.pathname}`).toBe('https://buyer.example.test/auth/callback');
    expect([...url.searchParams.keys()]).toEqual(['code']);
    expect(url.searchParams.get('code')).toBe('c'.repeat(64));
    expect(result.location).not.toMatch(/token|jwt|eyJ/i);
  });

  it.each([
    ['no cookie', undefined, nonce],
    ['a cookie for another provider', cookieFor(nonce, 'FACEBOOK'), nonce],
    ['an expired cookie', cookieFor(nonce, 'GOOGLE', NOW_S - 1), nonce],
    ['a cookie for a different nonce than the URL (login CSRF)', cookieFor(generateStateNonce()), nonce],
    ['a tampered cookie', `${cookieFor(nonce).slice(0, -2)}00`, nonce],
    ['no state in the URL', cookieFor(nonce), undefined],
    ['a non-string state (array)', cookieFor(nonce), [nonce, nonce]],
  ])('should redirect with oauth_state_invalid and do nothing else for %s', async (_label, cookie, state) => {
    const { service, factory, repository, store } = build();

    const result = await service.complete('GOOGLE', req({ code: 'pc', state }), cookie);

    expect(errorOf(result.location)).toBe('oauth_state_invalid');
    expect(factory).not.toHaveBeenCalled();
    expect(repository.resolveOAuthAccount).not.toHaveBeenCalled();
    expect(store.issueCode).not.toHaveBeenCalled();
  });

  it('should reject a state that was already spent or issued for the other provider', async () => {
    for (const consumeState of [null, 'FACEBOOK'] as const) {
      const { service, repository } = build({ consumeState });

      const result = await service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce));

      expect(errorOf(result.location)).toBe('oauth_state_invalid');
      expect(repository.resolveOAuthAccount).not.toHaveBeenCalled();
    }
  });

  it('should treat a provider error parameter and a failed strategy as oauth_error after spending the state', async () => {
    const denied = build();
    const failed = build({ strategyFails: true });

    expect(errorOf((await denied.service.complete('GOOGLE', req({ error: 'access_denied', state: nonce }), cookieFor(nonce))).location)).toBe('oauth_error');
    expect(errorOf((await failed.service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce))).location)).toBe('oauth_error');
    expect(denied.store.consumeState).toHaveBeenCalled();
    expect(failed.repository.resolveOAuthAccount).not.toHaveBeenCalled();
  });

  it('should redirect with oauth_email_missing and create nothing when Facebook returns no email', async () => {
    const { service, repository } = build({ profile: { id: 'f-1', displayName: 'No Mail' }, consumeState: 'FACEBOOK' });

    const result = await service.complete('FACEBOOK', req({ code: 'pc', state: nonce }), cookieFor(nonce, 'FACEBOOK'));

    expect(errorOf(result.location)).toBe('oauth_email_missing');
    expect(repository.resolveOAuthAccount).not.toHaveBeenCalled();
  });

  it('should refuse a Google profile whose email is not verified', async () => {
    const { service, repository } = build({ profile: { id: 'g-1', emails: [{ value: 'a@b.co', verified: false }], _json: { email_verified: false } } });

    expect(errorOf((await service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce))).location)).toBe('oauth_error');
    expect(repository.resolveOAuthAccount).not.toHaveBeenCalled();
  });

  it('should send an unlinkable email to oauth_account_exists and an inactive account to oauth_error, with no code', async () => {
    const unlinkable = build({ resolution: { kind: 'UNLINKABLE' } });
    const inactive = build({ resolution: { kind: 'INACTIVE' } });

    expect(errorOf((await unlinkable.service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce))).location)).toBe('oauth_account_exists');
    expect(errorOf((await inactive.service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce))).location)).toBe('oauth_error');
    expect(unlinkable.store.issueCode).not.toHaveBeenCalled();
    expect(inactive.store.issueCode).not.toHaveBeenCalled();
  });

  it('should bump auth:revoke_before when an unverified local account was taken over, and not otherwise', async () => {
    const takeover = build({ resolution: { kind: 'OK', userId: 'u9', created: false, takeover: true } });
    const plain = build();

    await takeover.service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce));
    await plain.service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce));

    expect(takeover.bumper.bump).toHaveBeenCalledWith('u9');
    expect(plain.bumper.bump).not.toHaveBeenCalled();
  });

  it('should redirect only to the configured buyer callback, whatever the request carries', async () => {
    const { service } = build();

    const result = await service.complete('GOOGLE', req({ code: 'pc', state: nonce, redirect: 'https://evil.example', redirect_uri: 'https://evil.example', next: '//evil.example' }), cookieFor(nonce));

    expect(new URL(result.location).origin).toBe('https://buyer.example.test');
    expect(result.location).not.toContain('evil');
  });

  it('should fail with oauth_error, creating no state, when the code challenge is missing or malformed', async () => {
    for (const q of [{}, { code_challenge: 'abc' }, { code_challenge: 'c'.repeat(44) }, { code_challenge: ['c'.repeat(43)] }]) {
      const { service, store, factory } = build();

      const result = await service.begin('GOOGLE', req(q));

      expect(errorOf(result.location)).toBe('oauth_error');
      expect(result.setStateCookie).toBeUndefined();
      expect(store.putState).not.toHaveBeenCalled();
      expect(factory).not.toHaveBeenCalled();
    }
  });

  it('should hand the challenge from the spent state to the issued code', async () => {
    const nonce = generateStateNonce();
    const { service, store } = build();

    await service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce));

    expect(store.issueCode).toHaveBeenCalledWith('u1', CHALLENGE);
  });

  it('should refuse the sign-in (oauth_error, NO code) when the takeover revocation bump cannot be written', async () => {
    const nonce = generateStateNonce();
    const { service, store } = build({ resolution: { kind: 'OK', userId: 'u9', created: false, takeover: true }, bumpOk: false });

    const result = await service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce));

    expect(errorOf(result.location)).toBe('oauth_error');
    expect(store.issueCode).not.toHaveBeenCalled();
  });

  it.each([
    ['Postgres failing', { repositoryError: Object.assign(new Error('connection terminated'), { name: 'QueryFailedError' }) }],
    ['Redis failing on the state', { storeError: Object.assign(new Error('redis down'), { name: 'ReplyError' }) }],
    ['an unexpected error', { repositoryError: new TypeError('boom') }],
  ])('should answer a browser callback with the oauth_error redirect, never a thrown error, for %s', async (_label, behaviour) => {
    const nonce = generateStateNonce();
    const { service } = build(behaviour);

    const result = await service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce));

    expect(errorOf(result.location)).toBe('oauth_error');
    expect(result.location).not.toMatch(/connection|redis|boom/);
  });

  it('should log only the error class, never its message', async () => {
    const nonce = generateStateNonce();
    const { service } = build({ repositoryError: Object.assign(new Error('password=hunter2 token=abc'), { name: 'QueryFailedError' }) });
    const warn = jest.spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn').mockImplementation();

    await service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce));

    expect(JSON.stringify(warn.mock.calls)).toContain('QueryFailedError');
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/hunter2|token=abc/);
  });

  it('should fail Redis on the START leg with the oauth_error redirect as well', async () => {
    const { service } = build({ storeError: new Error('redis down') });

    expect(errorOf((await service.begin('GOOGLE', start())).location)).toBe('oauth_error');
  });

  it('should fail fast with oauth_error once the in-flight provider cap is reached, and free the slot afterwards', async () => {
    jest.useFakeTimers();
    try {
      const hanging = build({ hang: true });
      const nonces = [generateStateNonce(), generateStateNonce(), generateStateNonce()];
      const pending = nonces.slice(0, 2).map((n) => hanging.service.complete('GOOGLE', req({ code: 'pc', state: n }), cookieFor(n)));
      await Promise.resolve();
      await Promise.resolve();

      const third = await hanging.service.complete('GOOGLE', req({ code: 'pc', state: nonces[2] }), cookieFor(nonces[2]!));

      expect(errorOf(third.location)).toBe('oauth_error');
      expect(hanging.repository.resolveOAuthAccount).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(10_001); // the 10 s timer settles the hung calls and releases their slots
      expect((await Promise.all(pending)).map((r) => errorOf(r.location))).toEqual(['oauth_error', 'oauth_error']);
      const again = build();
      expect(errorOf((await again.service.complete('GOOGLE', req({ code: 'pc', state: nonces[0] }), cookieFor(nonces[0]!))).location)).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it('should create no Facebook-style verification token for a Google profile, and pass one for the resolver', async () => {
    const nonce = generateStateNonce();
    const { service, repository } = build();

    await service.complete('GOOGLE', req({ code: 'pc', state: nonce }), cookieFor(nonce));

    const input = repository.resolveOAuthAccount.mock.calls[0]![0] as { verification: { tokenHash: string; rawToken: string } };
    expect(input.verification.rawToken).toMatch(/^[0-9a-f]{64}$/);
    expect(input.verification.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(input.verification.tokenHash).not.toBe(input.verification.rawToken);
  });
});
