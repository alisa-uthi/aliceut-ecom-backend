import type { AuthEmailVerificationRequestedPayload } from '@lib/contracts';

/** kafka-events 2.22. The topic name is also the event type. Partition key = aggregate id = user id. */
export const VERIFICATION_TOPIC = 'auth.email_verification_requested';
export const VERIFICATION_EVENT_VERSION = 1;

export type VerificationPortal = 'BUYER' | 'SELLER';

/**
 * ADR-0015: BUYER when the account holds BUYER (an account holding both gets the buyer link), otherwise SELLER. An account
 * with neither role (an admin) has no verification email: null.
 */
export function verificationPortal(roles: readonly string[]): VerificationPortal | null {
  if (roles.includes('BUYER')) {
    return 'BUYER';
  }
  return roles.includes('SELLER') ? 'SELLER' : null;
}

export interface VerificationEventInput {
  userId: string;
  email: string;
  fullName: string;
  rawToken: string;
  expiresAt: Date;
  portal: VerificationPortal;
  occurredAt: Date;
}

/** Structurally a platform DomainEvent; kept free of framework imports. Every payload field is non-null. */
export interface VerificationEvent {
  aggregateType: string;
  aggregateId: string;
  topic: string;
  eventType: string;
  eventVersion: number;
  payload: AuthEmailVerificationRequestedPayload;
  occurredAt: Date;
}

export function buildVerificationEvent(input: VerificationEventInput): VerificationEvent {
  return {
    aggregateType: 'identity.user',
    aggregateId: input.userId,
    topic: VERIFICATION_TOPIC,
    eventType: VERIFICATION_TOPIC,
    eventVersion: VERIFICATION_EVENT_VERSION,
    payload: {
      user_id: input.userId,
      email: input.email,
      full_name: input.fullName,
      verification_token: input.rawToken,
      expires_at: input.expiresAt.toISOString(),
      portal: input.portal,
    },
    occurredAt: input.occurredAt,
  };
}
