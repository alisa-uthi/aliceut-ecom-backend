// Public API of the platform module: outbox writer, relay store port, processed-event store.
export { buildOutboxRecord } from './src/outbox/outbox-record.factory';
export { OutboxService } from './src/outbox/outbox.service';
export { OUTBOX_SERVICE } from './src/outbox/outbox.types';
export type {
  DomainEvent,
  IOutboxService,
  OutboxRecord,
  PublicationStatus,
  TransactionHandle,
} from './src/outbox/outbox.types';
export { OUTBOX_RELAY_STORE } from './src/outbox/outbox-relay.types';
export type {
  ClaimedOutboxRow,
  ClaimResult,
  IOutboxRelayStore,
  OutboxBacklog,
  OutboxClaim,
} from './src/outbox/outbox-relay.types';
export { OutboxRelayTypeOrmStore, OUTBOX_RELAY_LOCK_KEY } from './src/outbox/outbox-relay.typeorm-store';
export { handleOnce } from './src/idempotency/idempotent-handler';
export type { HandleOutcome } from './src/idempotency/idempotent-handler';
export { PROCESSED_EVENT_STORE } from './src/idempotency/processed-event.types';
export type { IProcessedEventStore, ProcessedEventKey } from './src/idempotency/processed-event.types';
export { ProcessedEventTypeOrmStore, PROCESSED_OUTCOME_OK } from './src/idempotency/processed-event.typeorm-store';
export { EventSerializationError, OutboxTransactionRequiredError } from './src/errors/platform-errors';
export { PlatformModule } from './src/platform.module';
