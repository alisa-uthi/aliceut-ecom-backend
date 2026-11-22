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

/**
 * The relay could not reach what it needs to serialise or publish (Schema Registry down, subject
 * not registered yet). Nothing is wrong with the row, so it never spends an attempt: the relay
 * stops the pass and backs off as a whole.
 */
export class EventInfrastructureError extends AppError {
  readonly code = 'EVENT_INFRASTRUCTURE_UNAVAILABLE';

  constructor(message: string, context?: Record<string, unknown>) {
    super(message, context);
  }
}

/**
 * No Avro schema is registered for a topic's subject (the registry answered 404). Unlike an outage
 * this is permanent until someone registers the schema, and it is a condition of the TOPIC, not of
 * one row or of the whole relay: the relay skips that topic's rows, keeps publishing every other
 * topic, and after a bounded number of passes starts spending attempts so the rows end FAILED.
 */
export class EventSchemaMissingError extends AppError {
  readonly code = 'EVENT_SCHEMA_MISSING';

  constructor(
    readonly topic: string,
    message: string,
    context?: Record<string, unknown>,
  ) {
    super(message, context);
  }
}
