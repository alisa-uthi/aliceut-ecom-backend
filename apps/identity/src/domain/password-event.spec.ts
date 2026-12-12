import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Type } from 'avsc';

import {
  buildPasswordChangedEvent,
  buildPasswordResetRequestedEvent,
  hashResetToken,
  isWellFormedResetToken,
  issueResetToken,
  PASSWORD_CHANGED_TOPIC,
  PASSWORD_RESET_REQUESTED_TOPIC,
  PASSWORD_RESET_TOKEN_TTL_SECONDS,
  RESET_PORTALS,
} from './password-event';

const payloadType = (name: string): Type => {
  const avsc = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', '..', 'libs', 'contracts', 'avro', name), 'utf8')) as never;
  return (Type.forSchema(avsc) as unknown as { fields: Array<{ name: string; type: Type }> }).fields.find((f) => f.name === 'payload')!.type;
};
const NOW = new Date('2026-01-01T00:00:00Z');
const USER = '0198d0a0-0000-7000-8000-000000000001';

describe('reset token', () => {
  it('should be 256 random bits, store only the SHA-256, and live 60 minutes', () => {
    const a = issueResetToken(NOW);
    const b = issueResetToken(NOW);

    expect(a.token).toMatch(/^[0-9a-f]{64}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.hash).toBe(hashResetToken(a.token));
    expect(a.hash).not.toBe(a.token);
    expect(a.expiresAt.getTime() - NOW.getTime()).toBe(PASSWORD_RESET_TOKEN_TTL_SECONDS * 1000);
    expect(PASSWORD_RESET_TOKEN_TTL_SECONDS).toBe(3600);
  });

  it.each(['', 'abc', 'A'.repeat(64), 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)])('should refuse the malformed token %j', (t) => {
    expect(isWellFormedResetToken(t)).toBe(false);
  });

  it('should never accept ADMIN as a reset portal', () => {
    expect([...RESET_PORTALS]).toEqual(['BUYER', 'SELLER']);
  });
});

describe('auth.password_reset_requested event', () => {
  const event = buildPasswordResetRequestedEvent({
    userId: USER,
    email: 'ada@example.com',
    fullName: 'Ada',
    rawToken: 'a'.repeat(64),
    portal: 'SELLER',
    hasLocalPassword: false,
    expiresAt: new Date('2026-01-01T01:00:00Z'),
    occurredAt: NOW,
  });

  it('should name the topic as type, key on the user and be version 1', () => {
    expect(event).toMatchObject({ topic: PASSWORD_RESET_REQUESTED_TOPIC, eventType: 'auth.password_reset_requested', eventVersion: 1, aggregateType: 'identity.user', aggregateId: USER });
  });

  it('should carry every payload field, none null, and validate against the .avsc', () => {
    expect(event.payload).toEqual({
      user_id: USER,
      email: 'ada@example.com',
      full_name: 'Ada',
      reset_token: 'a'.repeat(64),
      portal: 'SELLER',
      has_local_password: false,
      expires_at: '2026-01-01T01:00:00.000Z',
    });
    expect(Object.values(event.payload).every((v) => v !== null && v !== undefined)).toBe(true);
    expect(payloadType('auth.password_reset_requested.avsc').isValid(event.payload)).toBe(true);
  });
});

describe('event full_name cap', () => {
  it('should cap full_name at 100 characters in both events, by code point', () => {
    const long = '\u{1F600}'.repeat(150);
    const requested = buildPasswordResetRequestedEvent({ userId: USER, email: 'a@b.c', fullName: long, rawToken: 'a'.repeat(64), portal: 'BUYER', hasLocalPassword: true, expiresAt: NOW, occurredAt: NOW });
    const changed = buildPasswordChangedEvent({ userId: USER, email: 'a@b.c', fullName: long, method: 'ACCOUNT_SETTING', changedAt: NOW });

    expect(Array.from(requested.payload.full_name)).toHaveLength(100);
    expect(Array.from(changed.payload.full_name)).toHaveLength(100);
  });
});

describe('auth.password_changed event', () => {
  it.each(['PASSWORD_RESET_LINK', 'ACCOUNT_SETTING'] as const)('should validate against the .avsc for %s', (method) => {
    const event = buildPasswordChangedEvent({ userId: USER, email: 'ada@example.com', fullName: 'Ada', method, changedAt: NOW });

    expect(event).toMatchObject({ topic: PASSWORD_CHANGED_TOPIC, eventType: 'auth.password_changed', eventVersion: 1, aggregateId: USER, occurredAt: NOW });
    expect(event.payload).toEqual({ user_id: USER, email: 'ada@example.com', full_name: 'Ada', changed_at: '2026-01-01T00:00:00.000Z', changed_method: method });
    expect(payloadType('auth.password_changed.avsc').isValid(event.payload)).toBe(true);
  });
});
