import { createHmac } from 'node:crypto';

import { Logger } from '@nestjs/common';

import { assertJwtSecret, parseAllowedOrigins } from '@lib/shared';

import type { OAuthConfig, OAuthProviderConfig } from './identity.options';

const BUYER_CALLBACK_PATH = '/auth/callback';

type Getter = { get: <T>(key: string) => T | undefined };

function provider(config: Getter, idKey: string, secretKey: string, callbackKey: string): OAuthProviderConfig | null {
  const clientId = config.get<string>(idKey);
  const clientSecret = config.get<string>(secretKey);
  const callbackUrl = config.get<string>(callbackKey);
  if (clientId === undefined || clientSecret === undefined || callbackUrl === undefined) {
    return null;
  }
  try {
    const url = new URL(callbackUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      return null;
    }
  } catch {
    return null;
  }
  return { clientId, clientSecret, callbackUrl };
}

const pathOf = (cfg: OAuthProviderConfig | null): string | null => (cfg === null ? null : new URL(cfg.callbackUrl).pathname);

/** `${BUYER_APP_URL}/auth/callback` when BUYER_APP_URL is an http(s) origin that is also in ALLOWED_ORIGINS; otherwise null (OAuth fails closed). */
export function buyerCallbackUrl(buyerAppUrl: string | undefined, allowedOrigins: readonly string[]): string | null {
  if (buyerAppUrl === undefined) {
    return null;
  }
  try {
    const url = new URL(buyerAppUrl);
    const httpOrigin = (url.protocol === 'https:' || url.protocol === 'http:') && url.username === '' && url.password === '';
    return httpOrigin && allowedOrigins.includes(url.origin) ? `${url.origin}${BUYER_CALLBACK_PATH}` : null;
  } catch {
    return null;
  }
}

/**
 * Everything OAuth reads from the environment, once. The state key is an HMAC of a fixed label under JWT_SECRET, so the
 * cookie signature and the access tokens never share a key. A missing or placeholder provider setting is not a boot error
 * here (the env schema requires real values in production): the routes answer with the spec's `oauth_error` instead.
 */
export function buildOAuthConfig(config: Getter): OAuthConfig {
  const logger = new Logger('OAuthConfig');
  const target = buyerCallbackUrl(config.get<string>('BUYER_APP_URL'), parseAllowedOrigins(config.get<string>('ALLOWED_ORIGINS') ?? ''));
  if (target === null) {
    logger.warn('BUYER_APP_URL is missing or its origin is not in ALLOWED_ORIGINS: OAuth sign-in is disabled');
  }
  const google = provider(config, 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL');
  const facebook = provider(config, 'FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET', 'FACEBOOK_CALLBACK_URL');
  return {
    google,
    facebook,
    buyerCallbackUrl: target,
    callbackPaths: { google: pathOf(google), facebook: pathOf(facebook) },
    stateKey: createHmac('sha256', assertJwtSecret(config.get<string>('JWT_SECRET'))).update('aliceut:oauth-state:v1', 'utf8').digest(),
  };
}
