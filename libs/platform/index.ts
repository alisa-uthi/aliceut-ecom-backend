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
  BackoffPolicy,
  OutboxBacklog,
  OutboxClaim,
} from './src/outbox/outbox-relay.types';
export { OutboxRelayTypeOrmStore, BACKLOG_COUNT_CAP, OUTBOX_CLAIM_SQL, OUTBOX_RELAY_LOCK_KEY } from './src/outbox/outbox-relay.typeorm-store';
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
export { ProcessedEventTypeOrmStore, PROCESSED_OUTCOME_OK } from './src/idempotency/processed-event.typeorm-store';
export { redriveFailedOutbox } from './src/outbox/outbox-redrive';
export type { RedriveFilter, RedriveResult } from './src/outbox/outbox-redrive';
export { EventInfrastructureError, EventSchemaMissingError, EventSerializationError, OutboxTransactionRequiredError } from './src/errors/platform-errors';
export { PlatformModule } from './src/platform.module';
export { JobLock, JOB_LOCK_LOGGER } from './src/scheduler/job-lock';
export type { JobLockLogger, JobLockResult } from './src/scheduler/job-lock';
export { JobRegistry, JOB_REGISTRY_CLOCK } from './src/scheduler/job-registry';
export { MetricsModule } from './src/metrics/metrics.module';
export { MetricsRegistry, ALLOWED_LABEL_NAMES, COLLECT_ERRORS_METRIC, COLLECT_TIMEOUT_MS, METRIC_PREFIX, MetricLabelError } from './src/metrics/metrics.registry';
export type { GaugeOptions, MetricsResponse } from './src/metrics/metrics.registry';
export { mountMetricsRoute } from './src/metrics/mount-metrics-route';
export { memoizeAsync } from './src/metrics/memoize-async';
