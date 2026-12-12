import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Type } from 'avsc';

import { isAcceptablePassword, normalizeEmail } from './password-policy';
import { buildVerificationEvent, verificationPortal, VERIFICATION_TOPIC } from './verification-event';
import { hashVerificationToken, isWellFormedVerificationToken, issueVerificationToken, VERIFICATION_TOKEN_TTL_SECONDS } from './verification-token';

describe('password policy (US-B-01)', () => {
  it.each(['abcdefg1', 'Passw0rd', '12345678a', `a1${'x'.repeat(126)}`, 'pässwörd1', 'пароль123'])('should accept %s', (password) => {
    expect(isAcceptablePassword(password)).toBe(true);
  });

  it.each(['', 'abc1', 'abcdefgh', '12345678', '!!!!!!!!', `a1${'x'.repeat(127)}`, '        ', 'abc 123'.slice(0, 5)])('should refuse %j', (password) => {
    expect(isAcceptablePassword(password)).toBe(false);
  });

  it('should lower-case and trim an email', () => {
    expect(normalizeEmail('  Ada@Example.COM ')).toBe('ada@example.com');
  });
});

describe('verification token', () => {
  const NOW = new Date('2026-01-01T00:00:00Z');

  it('should be 256 random bits, store only the SHA-256, and expire after exactly 24 hours', () => {
    const issued = issueVerificationToken(NOW);

    expect(issued.token).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(issued.hash).not.toBe(issued.token);
    expect(hashVerificationToken(issued.token)).toBe(issued.hash);
    expect(issued.expiresAt.getTime() - NOW.getTime()).toBe(VERIFICATION_TOKEN_TTL_SECONDS * 1000);
    expect(VERIFICATION_TOKEN_TTL_SECONDS).toBe(86_400);
  });

  it('should never repeat', () => {
    expect(new Set(Array.from({ length: 50 }, () => issueVerificationToken(NOW).token)).size).toBe(50);
  });

  it.each(['', 'x', 'A'.repeat(64), `${'a'.repeat(64)}0`])('should refuse the malformed token %j', (token) => {
    expect(isWellFormedVerificationToken(token)).toBe(false);
  });
});

describe('verification portal (ADR-0015)', () => {
  it.each([
    [['BUYER'], 'BUYER'],
    [['SELLER'], 'SELLER'],
    [['BUYER', 'SELLER'], 'BUYER'],
    [['SELLER', 'BUYER'], 'BUYER'],
    [['ADMIN'], null],
    [[], null],
  ])('should map roles %j to %s', (roles, portal) => {
    expect(verificationPortal(roles)).toBe(portal);
  });
});

describe('auth.email_verification_requested event', () => {
  const avsc = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', '..', 'libs', 'contracts', 'avro', 'auth.email_verification_requested.avsc'), 'utf8')) as never;
  const payloadType = (Type.forSchema(avsc) as unknown as { fields: Array<{ name: string; type: Type }> }).fields.find((f) => f.name === 'payload')!.type;
  const event = buildVerificationEvent({
    userId: '0198d0a0-0000-7000-8000-000000000001',
    email: 'ada@example.com',
    fullName: 'Ada Lovelace',
    rawToken: 'a'.repeat(64),
    expiresAt: new Date('2026-01-02T00:00:00Z'),
    portal: 'BUYER',
    occurredAt: new Date('2026-01-01T00:00:00Z'),
  });

  it('should name the topic as both topic and type, key on the user, and be version 1', () => {
    expect(event).toMatchObject({ topic: VERIFICATION_TOPIC, eventType: 'auth.email_verification_requested', eventVersion: 1, aggregateType: 'identity.user', aggregateId: '0198d0a0-0000-7000-8000-000000000001' });
  });

  it('should validate against the registered Avro schema with every field present and non-null', () => {
    expect(() => payloadType.toBuffer(event.payload)).not.toThrow();
    expect(payloadType.isValid(event.payload, { errorHook: (path) => { throw new Error(`invalid at ${path.join('.')}`); } })).toBe(true);
    expect(Object.keys(event.payload).sort()).toEqual(['email', 'expires_at', 'full_name', 'portal', 'user_id', 'verification_token']);
    expect(Object.values(event.payload).every((v) => typeof v === 'string' && v !== '')).toBe(true);
    expect(event.payload.portal).toBe('BUYER');
    expect(event.payload.expires_at).toBe('2026-01-02T00:00:00.000Z');
  });

  it('should fail Avro validation when a field is missing or null (so a regression is caught)', () => {
    expect(payloadType.isValid({ ...event.payload, full_name: null })).toBe(false);
    const withoutPortal: Record<string, unknown> = { ...event.payload };
    delete withoutPortal['portal'];
    expect(payloadType.isValid(withoutPortal)).toBe(true); // portal has an Avro default, the others do not
    const withoutToken: Record<string, unknown> = { ...event.payload };
    delete withoutToken['verification_token'];
    expect(payloadType.isValid(withoutToken)).toBe(false);
  });
});
