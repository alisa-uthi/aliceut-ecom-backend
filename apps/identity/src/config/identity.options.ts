export interface IdentityOptions {
  accessTtlSeconds: number;
  refreshTtlSeconds: number;
  /** Password hashes/verifications allowed to run at once (64 MiB each). */
  hashConcurrency: number;
  /** Callers allowed to wait for a hashing turn; beyond it the answer is 503 with Retry-After. */
  hashQueueLimit: number;
  /** Process-wide login attempts per minute, across every IP and account. */
  loginGlobalPerMinute: number;
  /** Pause between the 3 attempts to write auth:revoke_before. */
  revocationRetryDelayMs: number;
  /** Origins a cookie-authenticated request may come from; an absent Origin header is allowed (non-browser clients). */
  allowedOrigins: readonly string[];
  /** Registration hashes run in their own lane so a register flood cannot starve login verification (64 MiB each). */
  registerHashConcurrency: number;
  registerHashQueueLimit: number;
  /** Process-wide registrations per minute across every IP (the per-IP 5 per 15 min is the primary limit). */
  registerGlobalPerMinute: number;
  /** Provider calls in flight at once; beyond it a callback fails fast with oauth_error. */
  oauthMaxInflight: number;
  /** Whether cookies carry the Secure attribute and the `__Secure-` prefix: always in production, optional in development and test. */
  secureCookies: boolean;
}
export const IDENTITY_OPTIONS = Symbol('IDENTITY_OPTIONS');

/** Injected so expiry and rotation are testable without faking global time. */
export type IdentityClock = () => Date;
export const IDENTITY_CLOCK = Symbol('IDENTITY_CLOCK');

/** Login: 10 attempts per IP per 15 min (auth-jwt-design 5). The same budget applies per account. */
export const LOGIN_RATE_LIMIT = { name: 'auth-login', limit: 10, windowSeconds: 15 * 60 } as const;
export const LOGIN_ACCOUNT_RATE_LIMIT = { limit: 10, windowSeconds: 15 * 60 } as const;
/** Every other session route: the default API limit, 100 per IP per minute. */
export const DEFAULT_RATE_LIMIT = { name: 'auth-default', limit: 100, windowSeconds: 60 } as const;
export const REVOCATION_BUMP_ATTEMPTS = 3;
export const BUSY_RETRY_AFTER_SECONDS = 2;

/** Registration: 5 attempts per IP per 15 minutes (auth-jwt-design 5). */
export const REGISTER_RATE_LIMIT = { name: 'auth-register', limit: 5, windowSeconds: 15 * 60 } as const;
/** Not numbered by the spec: the token is 256 bits, so this only bounds a flood of requests carrying garbage tokens. */
export const VERIFY_EMAIL_RATE_LIMIT = { name: 'auth-verify-email', limit: 20, windowSeconds: 15 * 60 } as const;
/** Per IP, in front of the per-user limit below. */
export const RESEND_IP_RATE_LIMIT = { name: 'auth-resend-ip', limit: 20, windowSeconds: 60 * 60 } as const;
/** Resend: 3 per hour per authenticated user (auth-jwt-design 5). */
export const RESEND_USER_RATE_LIMIT = { limit: 3, windowSeconds: 60 * 60 } as const;
/** OAuth initiation: 20 per IP per minute (auth.md). The callbacks and the exchange share the same budget, under their own names. */
/** 1 resend per 5 minutes per address, on top of the 3 per hour per user: caps mail to a victim across the accounts that name it. */
export const RESEND_EMAIL_RATE_LIMIT = { limit: 1, windowSeconds: 5 * 60 } as const;
/** Registration attempts per address: an attacker cannot churn one victim's address (replace, mail, replace) faster than this. */
export const REGISTER_EMAIL_RATE_LIMIT = { limit: 3, windowSeconds: 60 * 60 } as const;
export const REGISTER_GLOBAL_KEY = 'rl:auth-register:global';
export const OAUTH_INITIATE_RATE_LIMIT = { name: 'auth-oauth-initiate', limit: 20, windowSeconds: 60 } as const;
export const OAUTH_CALLBACK_RATE_LIMIT = { name: 'auth-oauth-callback', limit: 20, windowSeconds: 60 } as const;
export const OAUTH_EXCHANGE_RATE_LIMIT = { name: 'auth-oauth-exchange', limit: 20, windowSeconds: 60 } as const;

export interface OAuthProviderConfig {
  clientId: string;
  clientSecret: string;
  /** Absolute, from the environment only. Never derived from the request (Host header). */
  callbackUrl: string;
}

export interface OAuthConfig {
  google: OAuthProviderConfig | null;
  facebook: OAuthProviderConfig | null;
  /** `${BUYER_APP_URL}/auth/callback`; null when BUYER_APP_URL is unset or its origin is not in ALLOWED_ORIGINS (OAuth then fails closed). */
  buyerCallbackUrl: string | null;
  /** Path of the provider callbacks, taken from the configured callback URLs (never from a constant). */
  callbackPaths: { google: string | null; facebook: string | null };
  /** HMAC key for the state cookie, derived from JWT_SECRET with a domain label. */
  stateKey: Uint8Array;
}
export const OAUTH_CONFIG = Symbol('OAUTH_CONFIG');

/** Creates the Passport strategy of one provider. Overridden in tests so no network is ever touched. */
export const OAUTH_STRATEGY_FACTORY = Symbol('OAUTH_STRATEGY_FACTORY');
