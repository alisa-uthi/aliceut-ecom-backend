import { createHmac } from 'node:crypto';

import {
  challengeFor,
  generateOAuthCode,
  isWellFormedChallenge,
  isWellFormedVerifier,
  verifierMatches,
  generateStateNonce,
  isWellFormedOAuthCode,
  normalizeProfile,
  OAUTH_ERROR,
  oauthCodeKey,
  oauthStateCookieName,
  sameNonce,
  signStateCookie,
  stateRecordKey,
  verifyStateCookie,
} from './oauth';

const KEY = createHmac('sha256', 'k'.repeat(32)).update('x').digest();
const OTHER_KEY = createHmac('sha256', 'z'.repeat(32)).update('x').digest();

describe('normalizeProfile', () => {
  const google = (over: Record<string, unknown> = {}): unknown => ({
    id: '1234567890',
    displayName: 'Ada Lovelace',
    emails: [{ value: 'Ada@Example.COM', verified: true }],
    _json: { email_verified: true },
    ...over,
  });

  it('should lower-case the email and mark a Google profile as provider-asserted', () => {
    expect(normalizeProfile('GOOGLE', google())).toEqual({
      ok: true,
      profile: { provider: 'GOOGLE', subject: '1234567890', email: 'ada@example.com', emailAssertedVerified: true, name: 'Ada Lovelace' },
    });
  });

  it('should refuse a Google profile whose email the provider did not verify (verified false, string "false", absent)', () => {
    for (const verified of [false, 'false', undefined]) {
      expect(normalizeProfile('GOOGLE', google({ emails: [{ value: 'a@b.co', verified }], _json: { email_verified: verified } }))).toEqual({ ok: false, error: OAUTH_ERROR.ERROR });
    }
  });

  it('should accept the string "true" of the userinfo endpoint', () => {
    expect(normalizeProfile('GOOGLE', google({ emails: [{ value: 'a@b.co', verified: 'true' }] }))).toMatchObject({ ok: true });
  });

  it('should report oauth_email_missing when there is no email at all', () => {
    expect(normalizeProfile('FACEBOOK', { id: '42', displayName: 'No Mail' })).toEqual({ ok: false, error: OAUTH_ERROR.EMAIL_MISSING });
    expect(normalizeProfile('FACEBOOK', { id: '42', emails: [{ value: '  ' }] })).toEqual({ ok: false, error: OAUTH_ERROR.EMAIL_MISSING });
    expect(normalizeProfile('FACEBOOK', { id: '42', emails: [] })).toEqual({ ok: false, error: OAUTH_ERROR.EMAIL_MISSING });
  });

  it('should never treat a Facebook email as provider-asserted, even if the profile claims it', () => {
    const result = normalizeProfile('FACEBOOK', { id: '42', displayName: 'F B', emails: [{ value: 'f@b.co', verified: true }], _json: { email_verified: true } });

    expect(result).toMatchObject({ ok: true, profile: { emailAssertedVerified: false } });
  });

  it.each([
    ['null', null],
    ['a string', 'x'],
    ['no id', { emails: [{ value: 'a@b.co', verified: true }] }],
    ['a numeric id', { id: 5, emails: [{ value: 'a@b.co', verified: true }] }],
    ['an id with a slash', { id: 'a/b', emails: [{ value: 'a@b.co', verified: true }] }],
    ['a malformed email', { id: '1', emails: [{ value: 'not-an-email', verified: true }], _json: { email_verified: true } }],
    ['a 300 character email', { id: '1', emails: [{ value: `${'a'.repeat(300)}@b.co`, verified: true }], _json: { email_verified: true } }],
  ])('should reject %s as oauth_error', (_label, raw) => {
    expect(normalizeProfile('GOOGLE', raw)).toMatchObject({ ok: false });
  });

  it('should strip control characters and cap the display name, falling back to the email local part', () => {
    const noisy = normalizeProfile('GOOGLE', google({ displayName: `  A\u0000B\n${'x'.repeat(200)}` }));
    const empty = normalizeProfile('GOOGLE', google({ displayName: '\u0000 ' }));

    expect(noisy.ok && noisy.profile.name.length).toBe(100);
    expect(noisy.ok && /\p{C}/u.test(noisy.profile.name)).toBe(false);
    expect(empty.ok && empty.profile.name).toBe('ada');
  });
});

describe('state cookie', () => {
  const nonce = generateStateNonce();
  const NOW = 1_000_000;

  it('should round-trip a freshly signed cookie for the same provider', () => {
    expect(verifyStateCookie(KEY, 'GOOGLE', signStateCookie(KEY, 'GOOGLE', nonce, NOW + 600), NOW)).toBe(nonce);
  });

  it('should reject an expired cookie, a cookie for the other provider, another key, a tampered nonce or expiry, and garbage', () => {
    const cookie = signStateCookie(KEY, 'GOOGLE', nonce, NOW + 600);
    const [n, e, s] = cookie.split('.') as [string, string, string];
    const bad = [
      verifyStateCookie(KEY, 'GOOGLE', cookie, NOW + 600),
      verifyStateCookie(KEY, 'FACEBOOK', cookie, NOW),
      verifyStateCookie(OTHER_KEY, 'GOOGLE', cookie, NOW),
      verifyStateCookie(KEY, 'GOOGLE', `${generateStateNonce()}.${e}.${s}`, NOW),
      verifyStateCookie(KEY, 'GOOGLE', `${n}.${String(NOW + 99999)}.${s}`, NOW),
      verifyStateCookie(KEY, 'GOOGLE', `${n}.${e}.${s.slice(0, -1)}${s.endsWith('0') ? '1' : '0'}`, NOW),
      verifyStateCookie(KEY, 'GOOGLE', `${n}.${e}`, NOW),
      verifyStateCookie(KEY, 'GOOGLE', 'a.b.c.d', NOW),
      verifyStateCookie(KEY, 'GOOGLE', '', NOW),
      verifyStateCookie(KEY, 'GOOGLE', undefined, NOW),
    ];

    expect(bad).toEqual(bad.map(() => null));
  });

  it('should compare nonces in constant time without throwing on a length mismatch', () => {
    expect(sameNonce(nonce, nonce)).toBe(true);
    expect(sameNonce(nonce, generateStateNonce())).toBe(false);
    expect(sameNonce(nonce, 'short')).toBe(false);
  });

  it('should give each provider its own cookie name and never put the nonce in the Redis key', () => {
    expect(oauthStateCookieName('GOOGLE', false)).toBe('oauth_state_google');
    expect(oauthStateCookieName('FACEBOOK', true)).toBe('__Secure-oauth_state_facebook');
    expect(stateRecordKey(nonce)).not.toContain(nonce);
  });
});

describe('authorization code', () => {
  it('should be 256 random bits as 64 lower-case hex characters, unique, under auth:oauth_code:', () => {
    const a = generateOAuthCode();

    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(isWellFormedOAuthCode(a)).toBe(true);
    expect(a).not.toBe(generateOAuthCode());
    expect(oauthCodeKey(a)).toBe(`auth:oauth_code:${a}`);
  });

  it.each(['', 'abc', 'A'.repeat(64), `${'a'.repeat(63)}g`, `${'a'.repeat(64)}\n`, '../'.repeat(30)])('should refuse a malformed code %#', (code) => {
    expect(isWellFormedOAuthCode(code)).toBe(false);
  });
});

describe('code binding (PKCE-style S256)', () => {
  const verifier = 'abcdefghijklmnopqrstuvwxyz0123456789-._~ABCDEFG';

  it('should derive the 43 character base64url SHA-256 challenge and match only the right verifier', () => {
    const challenge = challengeFor(verifier);

    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(isWellFormedChallenge(challenge)).toBe(true);
    expect(verifierMatches(verifier, challenge)).toBe(true);
    expect(verifierMatches(`${verifier}x`, challenge)).toBe(false);
    expect(verifierMatches(verifier, 'short')).toBe(false);
  });

  it('should match the RFC 7636 appendix B vector', () => {
    expect(challengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it.each(['', 'a'.repeat(42), 'a'.repeat(129), `${'a'.repeat(42)}!`, `${'a'.repeat(42)} `, 'a'.repeat(41) + '\n'])('should refuse the malformed verifier %#', (v) => {
    expect(isWellFormedVerifier(v)).toBe(false);
  });

  it.each(['a'.repeat(43), 'a'.repeat(128), `${'a'.repeat(40)}.-~`])('should accept the verifier %#', (v) => {
    expect(isWellFormedVerifier(v)).toBe(true);
  });

  it.each([undefined, null, 5, 'a'.repeat(42), 'a'.repeat(44), `${'a'.repeat(42)}=`])('should refuse the malformed challenge %j', (c) => {
    expect(isWellFormedChallenge(c)).toBe(false);
  });
});
