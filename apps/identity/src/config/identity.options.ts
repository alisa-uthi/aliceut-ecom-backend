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
