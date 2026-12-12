import type { AuthPasswordChangedPayload, AuthPasswordResetRequestedPayload } from '@lib/contracts';

import { generateRefreshToken, hashRefreshToken, isWellFormedRefreshToken } from './refresh-token';

/**
 * SECURITY (follow-up, not built): auth.password_reset_requested carries the RAW reset token in its payload, because the notification
 * consumer cannot build the link without it. Anyone who can read the topic, the outbox table or a log of the payload can take over the
 * account within 60 minutes. Needs: a topic ACL limited to the notification consumer, short retention, nulling `reset_token` in the
 * outbox row once published, and the audit consumer masking it. The consumer MUST HTML-escape every payload field it renders and build
 * the link from its own configured base URL only, never from the payload.
 */

/** Longest full_name the events carry (the registration DTO caps it at the same 100). */
export const EVENT_FULL_NAME_MAX = 100;
const capName = (name: string): string => Array.from(name).slice(0, EVENT_FULL_NAME_MAX).join('');

/** kafka-events: the topic name is also the event type; partition key = aggregate id = user id. */
export const PASSWORD_RESET_REQUESTED_TOPIC = 'auth.password_reset_requested';
export const PASSWORD_CHANGED_TOPIC = 'auth.password_changed';
export const PASSWORD_EVENT_VERSION = 1;

/** auth-jwt-design 9: 60 minutes, single use. */
export const PASSWORD_RESET_TOKEN_TTL_SECONDS = 60 * 60;

/** ADMIN is never accepted: V1 has no admin password-reset UI (api-design/auth.md "Forgot password"). */
export const RESET_PORTALS = ['BUYER', 'SELLER'] as const;
export type ResetPortal = (typeof RESET_PORTALS)[number];

export interface IssuedResetToken {
  /** Travels only in the outbox payload (the notification consumer builds the link from it). Never logged. */
  token: string;
  /** SHA-256 hex: the only form stored in identity.password_reset_token. */
  hash: string;
  expiresAt: Date;
}

/** 256 bits from the CSPRNG (64 hex characters), the same shape as the other opaque tokens. */
export function issueResetToken(now: Date, ttlSeconds: number = PASSWORD_RESET_TOKEN_TTL_SECONDS): IssuedResetToken {
  const token = generateRefreshToken();
  return { token, hash: hashRefreshToken(token), expiresAt: new Date(now.getTime() + ttlSeconds * 1000) };
}

export const hashResetToken = hashRefreshToken;
/** True only for a token this server could have issued; anything else never reaches the database. */
export const isWellFormedResetToken = isWellFormedRefreshToken;

/** Structurally a platform DomainEvent; kept free of framework imports. Every payload field is non-null. */
export interface PasswordEvent<TPayload> {
  aggregateType: string;
  aggregateId: string;
  topic: string;
  eventType: string;
  eventVersion: number;
  payload: TPayload;
  occurredAt: Date;
}

export interface PasswordResetRequestedInput {
  userId: string;
  email: string;
  fullName: string;
  rawToken: string;
  portal: ResetPortal;
  hasLocalPassword: boolean;
  expiresAt: Date;
  occurredAt: Date;
}

export function buildPasswordResetRequestedEvent(input: PasswordResetRequestedInput): PasswordEvent<AuthPasswordResetRequestedPayload> {
  return {
    aggregateType: 'identity.user',
    aggregateId: input.userId,
    topic: PASSWORD_RESET_REQUESTED_TOPIC,
    eventType: PASSWORD_RESET_REQUESTED_TOPIC,
    eventVersion: PASSWORD_EVENT_VERSION,
    payload: {
      user_id: input.userId,
      email: input.email,
      full_name: capName(input.fullName),
      reset_token: input.rawToken,
      portal: input.portal,
      has_local_password: input.hasLocalPassword,
      expires_at: input.expiresAt.toISOString(),
    },
    occurredAt: input.occurredAt,
  };
}

export interface PasswordChangedInput {
  userId: string;
  email: string;
  fullName: string;
  method: 'PASSWORD_RESET_LINK' | 'ACCOUNT_SETTING';
  changedAt: Date;
}

export function buildPasswordChangedEvent(input: PasswordChangedInput): PasswordEvent<AuthPasswordChangedPayload> {
  return {
    aggregateType: 'identity.user',
    aggregateId: input.userId,
    topic: PASSWORD_CHANGED_TOPIC,
    eventType: PASSWORD_CHANGED_TOPIC,
    eventVersion: PASSWORD_EVENT_VERSION,
    payload: {
      user_id: input.userId,
      email: input.email,
      full_name: capName(input.fullName),
      changed_at: input.changedAt.toISOString(),
      changed_method: input.method,
    },
    occurredAt: input.changedAt,
  };
}
