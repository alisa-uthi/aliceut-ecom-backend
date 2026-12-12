import { Agent } from 'node:https';

import { Strategy as FacebookStrategy, type Profile as FacebookProfile } from 'passport-facebook';
import { Strategy as GoogleStrategy, type Profile as GoogleProfile, type VerifyCallback } from 'passport-google-oauth20';

import type { OAuthStrategyFactory, OAuthStrategyLike } from './oauth.service';
import type { OAuthProviderConfig } from '../../config/identity.options';
import type { OAuthProvider } from '../../domain/oauth';

export const PROVIDER_SOCKET_TIMEOUT_MS = 10_000;
export const PROVIDER_MAX_SOCKETS = 50;

/**
 * The `oauth` client under passport-oauth2 sets no socket timeout, so a provider that accepts the connection and then goes
 * silent would hold the request (and its in-flight slot) forever. The agent gives every socket an idle timeout and the socket
 * is destroyed on it, which fails the request with an error the strategy reports through `error()`.
 */
export function createProviderAgent(timeoutMs: number = PROVIDER_SOCKET_TIMEOUT_MS): Agent {
  const agent = new Agent({ keepAlive: true, timeout: timeoutMs, maxSockets: PROVIDER_MAX_SOCKETS });
  const original = agent.createConnection.bind(agent);
  agent.createConnection = ((options: unknown, callback: unknown) => {
    const socket = (original as (o: unknown, c: unknown) => import('node:net').Socket)(options, callback);
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error('provider socket timeout')));
    return socket;
  });
  return agent;
}

interface WithOAuth2 {
  _oauth2: { setAgent: (agent: Agent) => void };
}

/**
 * The production factory. The verify callback hands the raw provider profile straight back: the provider access token and
 * refresh token are dropped on the spot (never stored, never logged), because the account logic needs only the identity.
 * `state` is supplied by OAuthService per request (options.state), not by the strategy's own session-backed store.
 */
export const createPassportStrategy: OAuthStrategyFactory = (provider: OAuthProvider, config: OAuthProviderConfig): OAuthStrategyLike => {
  const agent = createProviderAgent();
  if (provider === 'GOOGLE') {
    const strategy = new GoogleStrategy(
      { clientID: config.clientId, clientSecret: config.clientSecret, callbackURL: config.callbackUrl, scope: ['openid', 'email', 'profile'] },
      (_accessToken: string, _refreshToken: string, profile: GoogleProfile, done: VerifyCallback): void => done(null, profile),
    );
    (strategy as unknown as WithOAuth2)._oauth2.setAgent(agent);
    return strategy;
  }
  const strategy = new FacebookStrategy(
    { clientID: config.clientId, clientSecret: config.clientSecret, callbackURL: config.callbackUrl, profileFields: ['id', 'displayName', 'emails'], enableProof: true },
    (_accessToken: string, _refreshToken: string, profile: FacebookProfile, done: (error: unknown, user?: Express.User) => void): void => done(null, profile),
  );
  (strategy as unknown as WithOAuth2)._oauth2.setAgent(agent);
  return strategy;
};
