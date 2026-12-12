import type { Agent } from 'node:https';

import type { Request } from 'express';

import { createPassportStrategy, createProviderAgent, PROVIDER_MAX_SOCKETS, PROVIDER_SOCKET_TIMEOUT_MS } from './oauth-strategies';
import type { OAuthStrategyLike } from './oauth.service';
import { normalizeProfile } from '../../domain/oauth';

/**
 * Contract test against the REAL passport-google-oauth20 / passport-facebook / passport-oauth2 objects: only the two network
 * methods of the underlying `oauth` client are replaced, so a passport-oauth2 upgrade that changes the consent URL, the
 * state handling, the profile shape or the action callbacks breaks THIS test, not production.
 */
const CONFIG = { clientId: 'client-id', clientSecret: 'client-secret', callbackUrl: 'https://api.example.test/api/v1/auth/google/callback' };

interface Actions {
  redirect: (url: string) => void;
  success: (user: unknown) => void;
  fail: () => void;
  error: (e: unknown) => void;
}
type Internals = { _oauth2: Record<string, unknown> };

/** Drives one authenticate() the way OAuthService does (a prototype-derived instance with the action callbacks installed). */
function run(strategy: OAuthStrategyLike, req: Partial<Request>, options: Record<string, unknown>): Promise<{ kind: string; value?: unknown }> {
  return new Promise((resolve) => {
    const instance = Object.create(strategy) as OAuthStrategyLike & Actions;
    instance.redirect = (url: string): void => resolve({ kind: 'redirect', value: url });
    instance.success = (user: unknown): void => resolve({ kind: 'success', value: user });
    instance.fail = (): void => resolve({ kind: 'fail' });
    instance.error = (e: unknown): void => resolve({ kind: 'error', value: e });
    instance.authenticate(req as Request, options);
  });
}

describe('the real passport strategies (network stubbed)', () => {
  it('should build the Google consent URL from the config and the state the service supplies', async () => {
    const strategy = createPassportStrategy('GOOGLE', CONFIG);

    const result = await run(strategy, { query: {} }, { state: 'n'.repeat(64), scope: ['openid', 'email', 'profile'], session: false });

    expect(result.kind).toBe('redirect');
    const url = new URL(result.value as string);
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('client_id')).toBe('client-id');
    expect(url.searchParams.get('redirect_uri')).toBe(CONFIG.callbackUrl);
    expect(url.searchParams.get('state')).toBe('n'.repeat(64));
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('scope')).toBe('openid email profile');
  });

  it('should build the Facebook consent URL with the email scope', async () => {
    const result = await run(createPassportStrategy('FACEBOOK', { ...CONFIG, callbackUrl: 'https://api.example.test/api/v1/auth/facebook/callback' }), { query: {} }, { state: 'n'.repeat(64), scope: ['email'], session: false });

    const url = new URL(result.value as string);
    expect(url.hostname).toBe('www.facebook.com');
    expect(url.searchParams.get('scope')).toBe('email');
    expect(url.searchParams.get('state')).toBe('n'.repeat(64));
  });

  it('should exchange the code, fetch the profile and hand the raw profile (not the tokens) to the account logic', async () => {
    const strategy = createPassportStrategy('GOOGLE', CONFIG);
    const oauth2 = (strategy as unknown as Internals)._oauth2;
    let exchanged: { code?: string; params?: Record<string, string> } = {};
    oauth2['getOAuthAccessToken'] = (code: string, params: Record<string, string>, cb: (e: unknown, a?: string, r?: string, p?: unknown) => void): void => {
      exchanged = { code, params };
      cb(null, 'provider-access-token', 'provider-refresh-token', {});
    };
    oauth2['get'] = (_url: string, token: string, cb: (e: unknown, body?: string) => void): void => {
      expect(token).toBe('provider-access-token');
      cb(null, JSON.stringify({ sub: 'g-1', name: 'Grace Hopper', email: 'grace@example.com', email_verified: true }));
    };

    const result = await run(strategy, { query: { code: 'provider-code', state: 's' } }, { session: false });

    expect(result.kind).toBe('success');
    expect(exchanged.code).toBe('provider-code');
    expect(exchanged.params).toMatchObject({ grant_type: 'authorization_code', redirect_uri: CONFIG.callbackUrl });
    expect(JSON.stringify(result.value)).not.toContain('provider-access-token');
    expect(JSON.stringify(result.value)).not.toContain('provider-refresh-token');
    expect(normalizeProfile('GOOGLE', result.value)).toEqual({
      ok: true,
      profile: { provider: 'GOOGLE', subject: 'g-1', email: 'grace@example.com', emailAssertedVerified: true, name: 'Grace Hopper' },
    });
  });

  it('should parse a Facebook Graph profile and never mark it as provider-asserted', async () => {
    const strategy = createPassportStrategy('FACEBOOK', CONFIG);
    const oauth2 = (strategy as unknown as Internals)._oauth2;
    oauth2['getOAuthAccessToken'] = (_c: string, _p: unknown, cb: (e: unknown, a?: string, r?: string, p?: unknown) => void): void => cb(null, 'tok', undefined, {});
    oauth2['get'] = (_url: string, _t: string, cb: (e: unknown, body?: string) => void): void => cb(null, JSON.stringify({ id: 'fb-1', name: 'Fay Book', email: 'fay@example.com' }));

    const result = await run(strategy, { query: { code: 'c', state: 's' } }, { session: false });

    expect(normalizeProfile('FACEBOOK', result.value)).toMatchObject({ ok: true, profile: { subject: 'fb-1', email: 'fay@example.com', emailAssertedVerified: false } });
  });

  it('should report a failed token exchange through error(), not by throwing', async () => {
    const strategy = createPassportStrategy('GOOGLE', CONFIG);
    (strategy as unknown as Internals)._oauth2['getOAuthAccessToken'] = (_c: string, _p: unknown, cb: (e: unknown) => void): void => cb(new Error('token endpoint down'));

    expect((await run(strategy, { query: { code: 'c', state: 's' } }, { session: false })).kind).toBe('error');
  });

  it('should treat access_denied as a fail and any other provider error parameter as an error', async () => {
    const strategy = createPassportStrategy('GOOGLE', CONFIG);

    expect((await run(strategy, { query: { error: 'access_denied' } }, { session: false })).kind).toBe('fail');
    expect((await run(strategy, { query: { error: 'server_error' } }, { session: false })).kind).toBe('error');
  });
});

describe('the provider HTTP client', () => {
  it('should use a keep-alive https Agent with the idle timeout and the socket cap, installed on the oauth client of both strategies', () => {
    for (const provider of ['GOOGLE', 'FACEBOOK'] as const) {
      const strategy = createPassportStrategy(provider, CONFIG);

      const agent = (strategy as unknown as { _oauth2: { _agent: Agent } })._oauth2._agent;

      expect(agent).toBeDefined();
      expect((agent as unknown as { keepAlive: boolean }).keepAlive).toBe(true);
      expect(agent.maxSockets).toBe(PROVIDER_MAX_SOCKETS);
      expect((agent as unknown as { options: { timeout: number } }).options.timeout).toBe(PROVIDER_SOCKET_TIMEOUT_MS);
    }
    expect(PROVIDER_MAX_SOCKETS).toBe(50);
    expect(PROVIDER_SOCKET_TIMEOUT_MS).toBe(10_000);
  });

  it('should destroy a connected socket that stays silent past the timeout (real sockets, 100 ms)', async () => {
    const net = await import('node:net');
    const held: Array<import('node:net').Socket> = [];
    const server = net.createServer((c) => held.push(c)); // accepts the connection and never answers
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const agent = createProviderAgent(100);
    const port = (server.address() as import('node:net').AddressInfo).port;
    try {
      const socket = (agent.createConnection as unknown as (o: unknown) => import('node:net').Socket)({ host: '127.0.0.1', port, servername: 'localhost' });
      const outcome = await new Promise<string>((resolve) => {
        socket.on('error', (e) => resolve(e.message));
        socket.on('close', () => resolve('closed'));
        setTimeout(() => resolve('still open'), 2000);
      });

      expect(outcome).not.toBe('still open');
      expect(socket.destroyed).toBe(true);
    } finally {
      agent.destroy();
      held.forEach((c) => c.destroy());
      await new Promise((r) => server.close(r));
    }
  });
});
