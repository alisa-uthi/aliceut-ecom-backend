import { setTimeout as sleep } from 'node:timers/promises';

import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';

import type { EventEnvelope } from '@lib/contracts';
import {
  memoizeAsync,
  OUTBOX_RELAY_STORE,
  WorkerStateRegistry,
  type ClaimedOutboxRow,
  type IOutboxRelayStore,
  type OutboxClaim,
} from '@lib/platform';
import { runWithCorrelation } from '@lib/shared';

import { isInfrastructureError } from './infrastructure-error';
import { OnceEvery } from './once-every';
import {
  EVENT_PUBLISHER,
  EVENT_SERIALIZER,
  OUTBOX_RELAY_SETTINGS,
  type EventPublisher,
  type EventSerializer,
  type OutboxRelaySettings,
} from './outbox-relay.ports';
import { backoffDelayMs } from './retry-backoff';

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
  deadlineReached: false,
};

const ERROR_LOG_WINDOW_MS = 60_000;
const SHUTDOWN_CLOSE_TIMEOUT_MS = 5_000;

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
 * Two classes of failure (infrastructure-error.ts):
 * - infrastructure (Kafka or the registry unreachable, subject not registered yet): the row is
 *   innocent, so it keeps its attempts. The pass stops, commits the marks already made, and the
 *   WHOLE loop backs off exponentially (OUTBOX_RETRY_BASE_MS..OUTBOX_RETRY_MAX_MS) until a pass
 *   succeeds.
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
   * Graceful stop: the pass in flight ends after its current row and commits what it published.
   * It never hangs on a broker that is down (the producer close is time-boxed) and never throws
   * because the producer failed to close.
   */
  async stop(): Promise<void> {
    this.stopSignal.abort();
    await this.loop;
    this.loop = undefined;
    this.lastPassHeldLock = false;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SHUTDOWN_CLOSE_TIMEOUT_MS);
    });
    try {
      await Promise.race([
        this.publisher.close().catch((error: unknown) => this.logger.warn({ err: errorText(error) }, 'outbox publisher close failed')),
        timedOut,
      ]);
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
      try {
        await this.send(row);
      } catch (error) {
        if (isInfrastructureError(error)) {
          // Not the row's fault: keep its attempts, keep what this pass already published, stop.
          result.infrastructureFailure = true;
          this.logFailure('outbox relay: infrastructure unavailable, backing off', error, { eventId: row.id, topic: row.topic });
          break;
        }
        blockedKeys.add(row.key);
        const attempts = row.attempt_count + 1;
        const terminal = attempts >= this.settings.maxAttempts;
        await claim.recordFailure(row.id, attempts, terminal);
        result.failed += 1;
        result.exhausted += terminal ? 1 : 0;
        this.logFailure('outbox row failed', error, { eventId: row.id, topic: row.topic, attempts, terminal });
        continue;
      }
      if (await claim.markPublished(row.id)) {
        result.published += 1;
      } else {
        this.logger.warn({ eventId: row.id }, 'outbox row was no longer PENDING when marked published');
      }
    }
    return result;
  }

  private async send(row: ClaimedOutboxRow): Promise<void> {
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
      await this.publisher.publish({ topic: row.topic, key: row.key, value });
    });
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

  /** One log line per distinct failure per minute: a down broker must not write two lines a second. */
  private logFailure(message: string, error: unknown, fields: Record<string, unknown>): void {
    const text = errorText(error);
    if (this.errorLogs.shouldRun(`${message}:${text}`)) {
      this.logger.error({ ...fields, err: text }, message);
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
