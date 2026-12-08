import { setTimeout as sleep } from 'node:timers/promises';

import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';

import type { EventEnvelope } from '@lib/contracts';
import { buildSanitizer, DEFAULT_MAX_BODY_BYTES, DEFAULT_SENSITIVE_KEYS, runWithCorrelation } from '@lib/shared';

import { EVENT_PUBLISHER, type EventPublisher } from './event-publisher.port';
import { isInfrastructureError, isSchemaMissingError } from './infrastructure-error';
import { OnceEvery } from './once-every';
import {
  EVENT_SERIALIZER,
  OUTBOX_RELAY_SETTINGS,
  type EventSerializer,
  type OutboxRelaySettings,
} from './outbox-relay.ports';
import { backoffDelayMs } from './retry-backoff';
import { WorkerStateRegistry } from '../health/worker-state.registry';
import { memoizeAsync } from '../metrics/memoize-async';
import {
  OUTBOX_RELAY_STORE,
  type ClaimedOutboxRow,
  type IOutboxRelayStore,
  type OutboxClaim,
} from '../outbox/outbox-relay.types';

export interface RelayPassResult {
  /** False when another relay held the advisory lock and nothing was attempted. */
  acquired: boolean;
  claimed: number;
  published: number;
  /** Row-class failures: each spent one attempt. */
  failed: number;
  /** Rows now FAILED (attempt budget spent). */
  exhausted: number;
  /** Rows left PENDING in this pass behind an earlier failed row of the same aggregate. */
  deferred: number;
  /** An infrastructure failure ended the pass early; the rows involved kept their attempts. */
  infrastructureFailure: boolean;
  /** Rows left PENDING because their topic has no registered schema. */
  schemaMissing: number;
  /** The pass deadline passed and the rest of the batch was left for the next pass. */
  deadlineReached: boolean;
}

const EMPTY_PASS: RelayPassResult = {
  acquired: false,
  claimed: 0,
  published: 0,
  failed: 0,
  exhausted: 0,
  deferred: 0,
  infrastructureFailure: false,
  schemaMissing: 0,
  deadlineReached: false,
};

const ERROR_LOG_WINDOW_MS = 60_000;
const SHUTDOWN_CLOSE_TIMEOUT_MS = 5_000;
/** Slack added to the remaining pass deadline before an in-flight send is abandoned. */
const SEND_GRACE_MS = 250;

/** A send abandoned at the pass deadline. Named like kafkajs's timeout so the classifier treats it as infrastructure. */
class SendTimeoutError extends Error {
  override name = 'KafkaJSRequestTimeoutError';
}

/**
 * Transactional-outbox relay (US-P-10, backend-module-architecture 6). Each pass, under the
 * single-publisher advisory lock: claim the oldest claimable PENDING rows with FOR UPDATE SKIP
 * LOCKED in one transaction, serialise each to Avro, publish it, and mark it PUBLISHED. The marks
 * commit with the claim transaction.
 *
 * Delivery is at-least-once. A relay that dies between the broker acknowledging a message and the
 * claim transaction committing leaves the row PENDING (rollback), so the next relay publishes it
 * again; every consumer dedupes on event_id (platform.processed_event). A row committed as
 * PUBLISHED is never selected again, so it is never re-published.
 *
 * Three classes of failure (infrastructure-error.ts):
 * - infrastructure (Kafka or the registry unreachable, timing out or answering 5xx, or a send that
 *   outlives the pass deadline): the row is innocent, so it keeps its attempts. The pass stops,
 *   commits the marks already made, and the WHOLE loop backs off exponentially
 *   (OUTBOX_RETRY_BASE_MS..OUTBOX_RETRY_MAX_MS) until a pass succeeds.
 * - schema missing (the registry has no subject for a topic): permanent and per TOPIC, so it must not
 *   stop the pass. The topic's rows are skipped like a blocked key while every other topic keeps
 *   publishing. After OUTBOX_MISSING_SCHEMA_MAX_PASSES consecutive passes the topic's oldest row
 *   spends one attempt per pass, so a topic that is never fixed ends FAILED instead of silent forever.
 * - row (the payload does not fit its schema): spends an attempt; at OUTBOX_MAX_ATTEMPTS the row
 *   is FAILED.
 *
 * Per-aggregate ordering: the claim query hides rows behind a FAILED or backing-off row of the
 * same partition key, and within a pass a row that fails blocks its key's later rows, so nothing
 * overtakes an unpublished event of its aggregate. A FAILED row blocks its key until re-driven
 * (`npm run outbox:redrive`).
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private readonly stopSignal = new AbortController();
  private readonly errorLogs = new OnceEvery(ERROR_LOG_WINDOW_MS);
  private loop: Promise<void> | undefined;
  /**
   * Whether the most recent pass acquired the single-publisher lock. The lock is transaction
   * scoped, so no one can observe it "held" between passes: this is the last-pass proxy the health
   * check reports, which at the V1 replica count of 1 is true while the relay is draining.
   */
  private lastPassHeldLock = false;
  private consecutiveInfrastructureFailures = 0;
  /** Consecutive passes each topic has been skipped for a missing schema; cleared when it publishes. */
  private readonly missingSchemaPasses = new Map<string, number>();

  constructor(
    @Inject(OUTBOX_RELAY_STORE) private readonly store: IOutboxRelayStore,
    @Inject(EVENT_SERIALIZER) private readonly serializer: EventSerializer,
    @Inject(EVENT_PUBLISHER) private readonly publisher: EventPublisher,
    @Inject(OUTBOX_RELAY_SETTINGS) private readonly settings: OutboxRelaySettings,
    private readonly registry: WorkerStateRegistry,
  ) {}

  onApplicationBootstrap(): void {
    this.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  /** Whether the last pass held the lock (see `lastPassHeldLock`). */
  lockHeld(): boolean {
    return this.lastPassHeldLock;
  }

  start(): void {
    if (this.loop !== undefined) {
      return;
    }
    // One memoised backlog read serves the health probe AND the Prometheus gauges, so neither a
    // health check nor a scrape adds a query of its own beyond one per HEALTH_CACHE_MS window.
    const backlog = memoizeAsync(() => this.store.backlog(), this.settings.backlogCacheMs);
    this.registry.registerRelay({ lockHeld: () => this.lockHeld(), backlog });
    this.loop = this.runLoop();
  }

  /**
   * Graceful stop: the pass in flight ends after its current row and commits what it published,
   * but only for OUTBOX_STOP_TIMEOUT_MS (below Docker's 10 s grace). It never hangs on a broker that
   * is down, and never throws because the producer failed to close.
   */
  async stop(): Promise<void> {
    this.stopSignal.abort();
    await this.waitForLoop();
    this.loop = undefined;
    this.lastPassHeldLock = false;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SHUTDOWN_CLOSE_TIMEOUT_MS);
    });
    try {
      await Promise.race([
        this.publisher.close().catch((error: unknown) => this.logger.warn({ message: 'outbox publisher close failed', context: { error: errorText(error) } })),
        timedOut,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Waits for the pass in flight, but never longer than OUTBOX_STOP_TIMEOUT_MS. A pass stuck on a
   * broker that never answers is abandoned: its claim transaction is rolled back when the pool
   * closes, so every row stays PENDING and nothing is lost.
   */
  private async waitForLoop(): Promise<void> {
    if (this.loop === undefined) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.settings.stopTimeoutMs);
    });
    try {
      const outcome = await Promise.race([this.loop.then(() => 'done' as const), timedOut]);
      if (outcome === 'timeout') {
        this.logger.warn({
          message: 'outbox relay pass did not finish in time; abandoning it',
          context: { stopTimeoutMs: this.settings.stopTimeoutMs },
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * One polling pass. `signal` is a graceful stop: the pass ends after the row in flight and
   * commits the marks made so far. A thrown error (including a dropped connection) rolls the
   * whole claim back, leaving every row of the batch PENDING.
   */
  async runOnce(signal?: AbortSignal): Promise<RelayPassResult> {
    const backoff = { baseMs: this.settings.retryBaseMs, maxMs: this.settings.retryMaxMs };
    const deadline = Date.now() + this.settings.passDeadlineMs;
    const outcome = await this.store.claimBatch(this.settings.batchSize, backoff, (claim) =>
      this.processBatch(claim, signal, deadline),
    );
    return outcome.acquired ? outcome.result : EMPTY_PASS;
  }

  private async processBatch(claim: OutboxClaim, signal: AbortSignal | undefined, deadline: number): Promise<RelayPassResult> {
    const result: RelayPassResult = { ...EMPTY_PASS, acquired: true, claimed: claim.rows.length };
    const blockedKeys = new Set<string>();
    // Topics found to have no schema in this pass, and whether this pass already spent their attempt.
    const missingTopics = new Map<string, { attemptSpent: boolean }>();
    for (const row of claim.rows) {
      if (signal?.aborted) {
        break;
      }
      if (Date.now() >= deadline) {
        result.deadlineReached = true;
        break;
      }
      if (blockedKeys.has(row.key)) {
        result.deferred += 1;
        continue;
      }
      const missing = missingTopics.get(row.topic);
      if (missing !== undefined) {
        // Skipped like a blocked key: the row stays PENDING and so does everything behind it on its key.
        blockedKeys.add(row.key);
        result.schemaMissing += 1;
        if (!missing.attemptSpent && this.budgetSpent(row.topic)) {
          missing.attemptSpent = true;
          await this.spendAttempt(claim, row, new Error(`no schema registered for topic ${row.topic}`), result);
        }
        continue;
      }
      try {
        await this.send(row, deadline);
      } catch (error) {
        if (isSchemaMissingError(error) && !isInfrastructureError(error)) {
          await this.onSchemaMissing(claim, row, error, missingTopics, result);
          blockedKeys.add(row.key);
          continue;
        }
        if (isInfrastructureError(error)) {
          // Not the row's fault: keep its attempts, keep what this pass already published, stop.
          result.infrastructureFailure = true;
          this.logFailure('outbox relay: infrastructure unavailable, backing off', error, {}, '', row);
          break;
        }
        blockedKeys.add(row.key);
        await this.spendAttempt(claim, row, error, result);
        continue;
      }
      this.missingSchemaPasses.delete(row.topic);
      if (await claim.markPublished(row.id)) {
        result.published += 1;
      } else {
        runWithCorrelation(row.correlation_id, () =>
          this.logger.warn({ message: 'outbox row was no longer PENDING when marked published', context: rowContext(row) }),
        );
      }
    }
    return result;
  }

  /** First sight of a missing schema for a topic in this pass: count the pass, log, and spend an attempt if the budget is gone. */
  private async onSchemaMissing(
    claim: OutboxClaim,
    row: ClaimedOutboxRow,
    error: unknown,
    missingTopics: Map<string, { attemptSpent: boolean }>,
    result: RelayPassResult,
  ): Promise<void> {
    const passes = (this.missingSchemaPasses.get(row.topic) ?? 0) + 1;
    this.missingSchemaPasses.set(row.topic, passes);
    const state = { attemptSpent: false };
    missingTopics.set(row.topic, state);
    result.schemaMissing += 1;
    this.logFailure('outbox topic has no registered schema, skipping it', error, { passes }, row.topic, row);
    if (this.budgetSpent(row.topic)) {
      state.attemptSpent = true;
      await this.spendAttempt(claim, row, error, result);
    }
  }

  /** True once a topic has been skipped for OUTBOX_MISSING_SCHEMA_MAX_PASSES consecutive passes. */
  private budgetSpent(topic: string): boolean {
    return (this.missingSchemaPasses.get(topic) ?? 0) >= this.settings.missingSchemaMaxPasses;
  }

  /** Records one failed attempt on a row; at OUTBOX_MAX_ATTEMPTS it becomes FAILED. */
  private async spendAttempt(claim: OutboxClaim, row: ClaimedOutboxRow, error: unknown, result: RelayPassResult): Promise<void> {
    const attempts = row.attempt_count + 1;
    const terminal = attempts >= this.settings.maxAttempts;
    await claim.recordFailure(row.id, attempts, terminal);
    result.failed += 1;
    result.exhausted += terminal ? 1 : 0;
    this.logFailure('outbox row failed', error, { attempts, terminal }, `${row.id}:${String(terminal)}`, row);
  }

  private async send(row: ClaimedOutboxRow, deadline: number): Promise<void> {
    const envelope: EventEnvelope = {
      event_id: row.id,
      event_type: row.event_type,
      event_version: row.event_version,
      occurred_at: row.occurred_at.toISOString(),
      correlation_id: row.correlation_id,
      payload: row.payload,
    };
    // The row's correlation id is the originating request's: log lines of the publish carry it.
    await runWithCorrelation(row.correlation_id, async () => {
      const value = await this.serializer.serialize(row.topic, envelope);
      await this.withinDeadline(this.publisher.publish({ topic: row.topic, key: row.key, value }), deadline);
    });
  }

  /**
   * Races a send against what is left of the pass deadline (plus a small grace), so a broker that
   * accepts the connection and never answers cannot hold the claim transaction and the advisory
   * lock open. The timeout is infrastructure-class: the row keeps its attempts. A send that loses
   * the race may still reach the broker; consumers dedupe on event_id.
   */
  private async withinDeadline(send: Promise<void>, deadline: number): Promise<void> {
    const remaining = Math.max(deadline - Date.now(), 0) + SEND_GRACE_MS;
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new SendTimeoutError('publish did not complete before the pass deadline')), remaining);
    });
    try {
      await Promise.race([send, expiry]);
    } finally {
      clearTimeout(timer);
      send.catch(() => undefined); // a late failure of the abandoned send is not an unhandled rejection
    }
  }

  private async runLoop(): Promise<void> {
    const signal = this.stopSignal.signal;
    while (!signal.aborted) {
      let pauseMs = this.settings.pollIntervalMs;
      try {
        const pass = await this.runOnce(signal);
        this.lastPassHeldLock = pass.acquired;
        if (pass.infrastructureFailure) {
          pauseMs = Math.max(pauseMs, this.nextBackoffMs());
        } else {
          this.consecutiveInfrastructureFailures = 0;
          if (pass.published > 0 && pass.claimed >= this.settings.batchSize) {
            pauseMs = 0; // a full batch went out: more is likely waiting
          }
        }
      } catch (error) {
        this.lastPassHeldLock = false;
        pauseMs = Math.max(pauseMs, this.nextBackoffMs());
        this.logFailure('outbox relay pass failed', error, {});
      }
      if (pauseMs > 0 && !signal.aborted) {
        await sleep(pauseMs, undefined, { signal }).catch(() => undefined); // aborted: leave the loop
      }
    }
  }

  /** Whole-loop backoff: base * 2^(n-1) capped at OUTBOX_RETRY_MAX_MS; reset by a successful pass. */
  private nextBackoffMs(): number {
    this.consecutiveInfrastructureFailures += 1;
    return backoffDelayMs(this.consecutiveInfrastructureFailures, this.settings.retryBaseMs, this.settings.retryMaxMs);
  }

  /**
   * One log line per distinct failure per minute: a down broker must not write two lines a second.
   * `scope` makes the dedupe key specific (an event id plus whether the failure was terminal, or a
   * topic), so a terminal "row FAILED" line is never suppressed by an earlier non-terminal one.
   */
  private logFailure(message: string, error: unknown, fields: Record<string, unknown>, scope = '', row?: ClaimedOutboxRow): void {
    const text = errorText(error);
    if (this.errorLogs.shouldRun(`${message}:${scope}:${text}`)) {
      const context = { ...(row === undefined ? {} : rowContext(row)), ...fields, error: text };
      const write = (): void => this.logger.error({ message, context });
      // A row-level failure is logged inside the row's correlation context, so the line carries the
      // originating request's correlationId and can be followed from the API to the broker.
      if (row === undefined) {
        write();
      } else {
        runWithCorrelation(row.correlation_id, write);
      }
    }
  }
}

/** Same masking and size cap as HTTP bodies: the payload of an outbox row can hold personal data. */
const sanitizePayload = buildSanitizer(new Set(DEFAULT_SENSITIVE_KEYS), DEFAULT_MAX_BODY_BYTES);

/** The fields every row-level relay line carries under `context`, so one Grafana table can show them all. */
function rowContext(row: ClaimedOutboxRow): Record<string, unknown> {
  return {
    eventId: row.id,
    eventType: row.event_type,
    eventVersion: row.event_version,
    topic: row.topic,
    key: row.key,
    payload: sanitizePayload(row.payload),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
