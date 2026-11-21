import { AppError } from '@lib/shared';

/**
 * An outbox append outside an open transaction would break the atomic-commit guarantee
 * (US-P-10: no event is published outside the atomic commit path). It is a programming fault in
 * the calling module, never caller error, so it maps to 500 and the client message stays generic.
 */
export class OutboxTransactionRequiredError extends AppError {
  readonly code = 'OUTBOX_TRANSACTION_REQUIRED';

  constructor(reason: string) {
    super('The request could not be completed.', { reason });
  }
}

/**
 * The relay could not turn a row into an Avro message: no schema registered for the subject, or a
 * payload that does not fit it. A server-side fault; the row stays in the outbox.
 */
export class EventSerializationError extends AppError {
  readonly code = 'EVENT_SERIALIZATION_FAILED';

  constructor(message: string, context?: Record<string, unknown>) {
    super(message, context);
  }
}
