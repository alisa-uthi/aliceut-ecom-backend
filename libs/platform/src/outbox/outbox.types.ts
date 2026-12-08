/**
 * Outbox types (US-P-10). OutboxService persists these inside the caller's transaction; the relay
 * runs in apps/outbox-relay behind IOutboxRelayStore. This file touches no database.
 *
 * `OutboxRecord` mirrors data-model-erd.md `platform.outbox_event`: eleven NOT NULL columns the
 * insert must name (`aggregate_type`, `aggregate_id`, `topic`, `key`, `event_type`,
 * `event_version`, `payload`, `correlation_id`, `occurred_at`, `created_at`, `updated_at`) plus
 * `id`, which the database also defaults. `publication_status` and `attempt_count` carry database
 * defaults (`'PENDING'`, `0`); the record states them explicitly so a fixture and the schema
 * cannot disagree. `published_at` is nullable and set by the relay, so it is absent here.
 */
export type PublicationStatus = 'PENDING' | 'PUBLISHED' | 'FAILED';

/** What a producing module hands to OutboxService.append, inside its own transaction. */
export interface DomainEvent<TPayload = unknown> {
  aggregateType: string;
  /** UUID of the aggregate; it becomes the Kafka partition key. */
  aggregateId: string;
  topic: string;
  eventType: string;
  eventVersion: number;
  payload: TPayload;
  /** A UUID. Defaults to the current AsyncLocalStorage correlation id when omitted. */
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
  attempt_count: number;
  created_at: string;
  updated_at: string;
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
