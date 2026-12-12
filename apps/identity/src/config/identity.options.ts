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
  /** Reset and change hashing lane (64 MiB each), separate from registration and login. */
  recoveryHashConcurrency: number;
  recoveryHashQueueLimit: number;
  /** Process-wide forgot-password requests per minute across every IP and address. */
  forgotGlobalPerMinute: number;
  /** Floor on the forgot-password response time (ms), so a queued request and a silent no-op take about as long. 0 disables it. */
  forgotMinResponseMs: number;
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

/** Forgot password: 3 per hour per address (auth-jwt-design 5), counted for known and unknown addresses alike. */
export const FORGOT_EMAIL_RATE_LIMIT = { limit: 3, windowSeconds: 60 * 60 } as const;
export const FORGOT_GLOBAL_KEY = 'rl:auth-forgot:global';
/** Per IP, in front of the per-address limit: bounds one client spraying addresses. */
export const FORGOT_IP_RATE_LIMIT = { name: 'auth-forgot', limit: 10, windowSeconds: 60 * 60 } as const;
/** Reset password: 5 attempts per token per hour (auth-jwt-design 5); keyed on the hash of whatever string was presented. */
export const RESET_TOKEN_RATE_LIMIT = { limit: 5, windowSeconds: 60 * 60 } as const;
/** Per IP, in front of the per-token limit: a client cannot dodge it by presenting a fresh garbage token each time. */
export const RESET_IP_RATE_LIMIT = { name: 'auth-reset', limit: 20, windowSeconds: 60 * 60 } as const;
/** Recovery routes: the longer budget (about 1 s in total) for the auth:revoke_before write, because the password already changed. */
export const RECOVERY_REVOCATION_RETRY = { attempts: 5, delayMs: 100 } as const;
/** The one message for every failure of a change-password credential check (wrong password, stale hash, bad session, inactive account). */
export const CHANGE_PASSWORD_REFUSED_MESSAGE = 'Current password is incorrect';
/** Change password: 10 wrong or right attempts per user per 15 minutes, the same budget as a login account. */
export const CHANGE_PASSWORD_USER_RATE_LIMIT = { limit: 10, windowSeconds: 15 * 60 } as const;
export const CHANGE_PASSWORD_IP_RATE_LIMIT = { name: 'auth-change-password', limit: 20, windowSeconds: 15 * 60 } as const;

/** Profile and address routes (api-design/profile.md): the default API budget, 100 per IP per minute, under their own counter names. */
export const PROFILE_RATE_LIMIT = { name: 'profile', limit: 100, windowSeconds: 60 } as const;
/** Logo upload decodes and re-encodes an image: 10 per IP per hour, and the same 10 per user per hour in the service. */
export const LOGO_IP_RATE_LIMIT = { name: 'profile-logo', limit: 10, windowSeconds: 60 * 60 } as const;
export const LOGO_USER_RATE_LIMIT = { limit: 10, windowSeconds: 60 * 60 } as const;
/** Image decodes run on the libuv pool; at most this many at once, this many waiting, then 503 + Retry-After. */
export const LOGO_PROCESS_CONCURRENCY = 2;
export const LOGO_PROCESS_QUEUE_LIMIT = 8;
