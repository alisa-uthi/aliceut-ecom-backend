/**
 * Types only (US-P-10). The `platform.outbox_event` table, the TypeORM entity and the relay
 * arrive with the migrations; nothing here touches a database.
 *
 * Column set mirrors backend-module-architecture (phase-1) "Producing side": all eleven columns
 * are NOT NULL, and `key` is the aggregate id rendered as text.
 */
export type PublicationStatus = 'PENDING' | 'PUBLISHED';

/** What a producing module hands to OutboxService.append, inside its own transaction. */
export interface DomainEvent<TPayload = unknown> {
  aggregateType: string;
  aggregateId: string;
  topic: string;
  eventType: string;
  eventVersion: number;
  payload: TPayload;
  /** Defaults to the current AsyncLocalStorage correlation id when omitted. */
  correlationId?: string | undefined;
  /** Defaults to now (UTC) when omitted. */
  occurredAt?: Date | undefined;
}

/** A fully-populated row as it will be persisted. */
export interface OutboxRecord<TPayload = unknown> {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  topic: string;
  key: string;
  event_type: string;
  event_version: number;
  payload: TPayload;
  correlation_id: string;
  occurred_at: string;
  publication_status: PublicationStatus;
}

/**
 * Opaque handle for the caller's open transaction. The concrete type (a TypeORM EntityManager)
 * is only known inside infrastructure code, so callers and this port stay ORM-free.
 */
export type TransactionHandle = object;

export interface IOutboxService {
  /** MUST be called inside the same transaction as the domain change (no publish-after-commit). */
  append(event: DomainEvent, tx: TransactionHandle): Promise<OutboxRecord>;
}

export const OUTBOX_SERVICE = Symbol('IOutboxService');
