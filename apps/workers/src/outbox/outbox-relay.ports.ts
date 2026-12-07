import type { EventEnvelope } from '@lib/contracts';

/**
 * Turns an event envelope into the bytes put on the topic. A port so the relay is tested with a
 * fake and never needs a Schema Registry; the real adapter resolves the schema by subject.
 *
 * Failure contract: reject with an infrastructure-class error (see infrastructure-error.ts) when
 * the registry is unreachable or the subject is not registered; reject with anything else when
 * this one payload does not fit its schema (a row error that spends an attempt).
 */
export interface EventSerializer {
  serialize(topic: string, envelope: EventEnvelope): Promise<Buffer>;
}
export const EVENT_SERIALIZER = Symbol('EventSerializer');

export interface OutboundMessage {
  topic: string;
  /** Partition key: the aggregate id, so one aggregate stays on one partition. */
  key: string;
  value: Buffer;
  /** Optional record headers, e.g. the dead-letter reason on a message routed to `<group>.dlq`. */
  headers?: Record<string, string>;
}

/** Sends one message and resolves only once the broker acknowledged it. */
export interface EventPublisher {
  publish(message: OutboundMessage): Promise<void>;
  /** Releases the broker connection; safe to call when never connected. */
  close(): Promise<void>;
}
export const EVENT_PUBLISHER = Symbol('EventPublisher');

export interface OutboxRelaySettings {
  /** OUTBOX_POLL_INTERVAL_MS: pause between passes when the outbox is drained. */
  pollIntervalMs: number;
  /** OUTBOX_BATCH_SIZE: rows claimed (and held in one transaction) per pass. */
  batchSize: number;
  /** OUTBOX_MAX_ATTEMPTS: row-class failures after which a row becomes FAILED. */
  maxAttempts: number;
  /** OUTBOX_RETRY_BASE_MS / OUTBOX_RETRY_MAX_MS: backoff between attempts of one row, and between passes after an infrastructure failure. */
  retryBaseMs: number;
  retryMaxMs: number;
  /** OUTBOX_PASS_DEADLINE_MS: wall clock after which a pass takes no new row, bounding the lock and transaction hold. */
  passDeadlineMs: number;
  /**
   * OUTBOX_MISSING_SCHEMA_MAX_PASSES: consecutive passes a topic may be skipped for a missing schema
   * before each further pass spends one attempt on that topic's oldest rows, so they reach FAILED.
   */
  missingSchemaMaxPasses: number;
  /** OUTBOX_STOP_TIMEOUT_MS: how long stop() waits for the pass in flight before giving up on it. */
  stopTimeoutMs: number;
  /** HEALTH_CACHE_MS: how long one backlog read is shared by the health probe and the gauges. */
  backlogCacheMs: number;
}
export const OUTBOX_RELAY_SETTINGS = Symbol('OutboxRelaySettings');
