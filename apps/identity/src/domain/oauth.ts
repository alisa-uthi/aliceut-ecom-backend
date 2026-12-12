import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const OAUTH_PROVIDERS = ['GOOGLE', 'FACEBOOK'] as const;
export type OAuthProvider = (typeof OAUTH_PROVIDERS)[number];

/**
 * The `?error=` values of the callback redirect (api-design/auth.md). `oauth_account_exists` is an addition: the email
 * belongs to an account the provider cannot vouch for (see the spec amendment).
 */
export const OAUTH_ERROR = {
  STATE_INVALID: 'oauth_state_invalid',
  ERROR: 'oauth_error',
  EMAIL_MISSING: 'oauth_email_missing',
  ACCOUNT_EXISTS: 'oauth_account_exists',
} as const;
export type OAuthErrorCode = (typeof OAUTH_ERROR)[keyof typeof OAUTH_ERROR];

/** Only Google asserts that the address is verified (`email_verified`). Graph API gives no such flag, so Facebook never links. */
export const PROVIDER_ASSERTS_VERIFIED_EMAIL: Readonly<Record<OAuthProvider, boolean>> = { GOOGLE: true, FACEBOOK: false };

export interface OAuthProfile {
  provider: OAuthProvider;
  subject: string;
  email: string;
  /** True only when the provider itself asserted the address is verified. */
  emailAssertedVerified: boolean;
  name: string;
}

export type ProfileResult = { ok: true; profile: OAuthProfile } | { ok: false; error: OAuthErrorCode };

const SUBJECT_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const EMAIL_PATTERN = /^[^\s@\p{C}]+@[^\s@\p{C}]+\.[^\s@\p{C}]+$/u;
const MAX_EMAIL_LENGTH = 254;
const MAX_NAME_LENGTH = 100;

const asRecord = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null);
const isTrue = (value: unknown): boolean => value === true || value === 'true';

function displayName(raw: Record<string, unknown>, email: string): string {
  const candidate = typeof raw['displayName'] === 'string' ? raw['displayName'] : '';
  const cleaned = candidate.replace(/\p{C}/gu, '').trim().slice(0, MAX_NAME_LENGTH);
  return cleaned === '' ? (email.split('@')[0] ?? email).slice(0, MAX_NAME_LENGTH) : cleaned;
}

/**
 * Turns the provider profile (the object passport-google-oauth20 / passport-facebook hand back) into the one shape the
 * account logic reads. Google must assert `email_verified`; without it the profile is refused. An absent email is
 * `oauth_email_missing` (Facebook may not return one).
 */
export function normalizeProfile(provider: OAuthProvider, rawProfile: unknown): ProfileResult {
  const raw = asRecord(rawProfile);
  const subject = raw === null ? undefined : raw['id'];
  if (raw === null || typeof subject !== 'string' || !SUBJECT_PATTERN.test(subject)) {
    return { ok: false, error: OAUTH_ERROR.ERROR };
  }
  const first = Array.isArray(raw['emails']) ? asRecord(raw['emails'][0]) : null;
  const value = first?.['value'];
  if (typeof value !== 'string' || value.trim() === '') {
    return { ok: false, error: OAUTH_ERROR.EMAIL_MISSING };
  }
  const email = value.trim().toLowerCase();
  if (email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
    return { ok: false, error: OAUTH_ERROR.ERROR };
  }
  const json = asRecord(raw['_json']);
  const asserted = PROVIDER_ASSERTS_VERIFIED_EMAIL[provider] && (isTrue(first?.['verified']) || isTrue(json?.['email_verified']));
  if (PROVIDER_ASSERTS_VERIFIED_EMAIL[provider] && !asserted) {
    return { ok: false, error: OAUTH_ERROR.ERROR };
  }
  return { ok: true, profile: { provider, subject, email, emailAssertedVerified: asserted, name: displayName(raw, email) } };
}

// ---- CSRF state: a signed, short-lived cookie bound to the browser, plus a single-use server record ----

/** `__Secure-` binds the cookie to a Secure origin; the plain name is for development and test over http only (Safari does not store Secure cookies on localhost). */
export const oauthStateCookieName = (provider: OAuthProvider, secure: boolean): string => `${secure ? '__Secure-' : ''}oauth_state_${provider.toLowerCase()}`;
export const OAUTH_STATE_TTL_SECONDS = 300;
const NONCE_PATTERN = /^[0-9a-f]{64}$/;

export const generateStateNonce = (): string => randomBytes(32).toString('hex');
export const isWellFormedStateNonce = (value: unknown): value is string => typeof value === 'string' && NONCE_PATTERN.test(value);
/** Redis key of the single-use record; the nonce itself is not written to Redis. */
export const stateRecordKey = (nonce: string): string => `auth:oauth_state:${createHash('sha256').update(nonce, 'utf8').digest('hex')}`;

const signature = (key: Uint8Array, provider: OAuthProvider, nonce: string, expiresAt: number): string =>
  createHmac('sha256', key).update(`oauth-state|${provider}|${nonce}|${String(expiresAt)}`, 'utf8').digest('hex');

/** `nonce.expiresAtSeconds.hmac`. The HMAC binds provider, nonce and expiry under a key derived from the server secret. */
export function signStateCookie(key: Uint8Array, provider: OAuthProvider, nonce: string, expiresAt: number): string {
  return `${nonce}.${String(expiresAt)}.${signature(key, provider, nonce, expiresAt)}`;
}

/** The nonce when the cookie is well formed, signed for this provider and unexpired; otherwise null. */
export function verifyStateCookie(key: Uint8Array, provider: OAuthProvider, cookie: string | undefined, nowSeconds: number): string | null {
  const parts = cookie?.split('.') ?? [];
  const [nonce, exp, sig] = parts;
  if (parts.length !== 3 || !isWellFormedStateNonce(nonce) || exp === undefined || !/^\d{1,12}$/.test(exp) || sig === undefined) {
    return null;
  }
  const expiresAt = Number(exp);
  const expected = Buffer.from(signature(key, provider, nonce, expiresAt), 'utf8');
  const given = Buffer.from(sig, 'utf8');
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return null;
  }
  return expiresAt > nowSeconds ? nonce : null;
}

/** Constant-time equality of the nonce in the URL and the one in the cookie. */
export function sameNonce(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

// ---- Authorization code (auth.md "No token in the redirect URL") ----

export const OAUTH_CODE_KEY_PREFIX = 'auth:oauth_code:';
export const OAUTH_CODE_TTL_SECONDS = 60;
const CODE_PATTERN = /^[0-9a-f]{64}$/;

/** `crypto.randomBytes(32).toString('hex')`: opaque, not a JWT, carries no claims. */
// ---- Code binding (PKCE-style, S256): the SPA keeps a verifier, sends only its SHA-256 when it starts the flow, and proves it at the exchange ----

/** base64url of a SHA-256 digest is exactly 43 characters. */
export const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636 code_verifier: 43 to 128 unreserved characters. */
export const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
export const isWellFormedChallenge = (value: unknown): value is string => typeof value === 'string' && CODE_CHALLENGE_PATTERN.test(value);
export const isWellFormedVerifier = (value: unknown): value is string => typeof value === 'string' && CODE_VERIFIER_PATTERN.test(value);
export const challengeFor = (verifier: string): string => createHash('sha256').update(verifier, 'ascii').digest('base64url');

/** Constant-time: SHA-256(verifier) equals the challenge stored with the code. */
export function verifierMatches(verifier: string, challenge: string): boolean {
  const expected = Buffer.from(challengeFor(verifier), 'utf8');
  const given = Buffer.from(challenge, 'utf8');
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export const generateOAuthCode = (): string => randomBytes(32).toString('hex');
export const isWellFormedOAuthCode = (code: string): boolean => CODE_PATTERN.test(code);
export const oauthCodeKey = (code: string): string => `${OAUTH_CODE_KEY_PREFIX}${code}`;
