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
export { HealthModule } from './src/health/health.module';
export { HealthService } from './src/health/health.service';
export { HealthController } from './src/health/health.controller';
export { toHealthResponse, HEALTH_UNAVAILABLE_MESSAGE } from './src/health/health-response';
export { describeError } from './src/health/describe-error';
export {
  WorkerStateRegistry,
  SchedulerProbe,
  ConsumersProbe,
  OutboxRelayProbe,
  NOT_STARTED,
} from './src/health/worker-state.registry';
export type {
  SchedulerStateSource,
  ConsumerGroupStateSource,
  RelayStateSource,
  RelayBacklog,
} from './src/health/worker-state.registry';
export { HEALTH_PROBES, HEALTH_OPTIONS } from './src/health/health.types';
export type {
  CheckReport,
  CheckState,
  DependencyProbe,
  HealthOptions,
  HealthReport,
  HealthStatus,
  PingPort,
  ProbeOutcome,
} from './src/health/health.types';
