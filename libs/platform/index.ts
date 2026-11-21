// Public API of the platform module. Sprint 0 exposes types and pure helpers only; the
// TypeORM-backed OutboxService, relay and processed-event store arrive with the migrations.
export { buildOutboxRecord } from './src/outbox/outbox-record.factory';
export { OUTBOX_SERVICE } from './src/outbox/outbox.types';
export type {
  DomainEvent,
  IOutboxService,
  OutboxRecord,
  PublicationStatus,
  TransactionHandle,
} from './src/outbox/outbox.types';
export { handleOnce } from './src/idempotency/idempotent-handler';
export type { HandleOutcome } from './src/idempotency/idempotent-handler';
export { PROCESSED_EVENT_STORE } from './src/idempotency/processed-event.types';
export type { IProcessedEventStore, ProcessedEventKey } from './src/idempotency/processed-event.types';
