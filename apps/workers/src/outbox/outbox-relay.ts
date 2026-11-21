import { setTimeout as sleep } from 'node:timers/promises';

import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';

import type { EventEnvelope } from '@lib/contracts';
import { OUTBOX_RELAY_STORE, type ClaimedOutboxRow, type IOutboxRelayStore } from '@lib/platform';
import { runWithCorrelation } from '@lib/shared';

import { OutboxRelayStatus } from './outbox-relay-status';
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
  failed: number;
  /** Rows now FAILED (attempt budget spent). */
  exhausted: number;
  /** Rows left PENDING this pass: still in backoff, or behind an earlier failed row of the same aggregate. */
  deferred: number;
}

const EMPTY_PASS: RelayPassResult = { acquired: false, claimed: 0, published: 0, failed: 0, exhausted: 0, deferred: 0 };

/**
 * Transactional-outbox relay (US-P-10, backend-module-architecture 6). Each pass, under the
 * single-publisher advisory lock: claim the oldest PENDING rows with FOR UPDATE SKIP LOCKED in one
 * transaction, serialise each to Avro, publish it, and mark it PUBLISHED. The marks commit with
 * the claim transaction.
 *
 * Delivery is at-least-once. A relay that dies between the broker acknowledging a message and the
 * claim transaction committing leaves the row PENDING (rollback), so the next relay publishes it
 * again; every consumer dedupes on event_id (platform.processed_event). What never happens is the
 * reverse: a row committed as PUBLISHED is never selected again, so it is never re-published.
 *
 * Per-aggregate ordering: once a row fails or is deferred in a pass, later rows with the same
 * partition key are skipped for that pass, so a retry cannot be overtaken by its successor.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(OutboxRelay.name);
  private readonly stopSignal = new AbortController();
  private loop: Promise<void> | undefined;

  constructor(
    @Inject(OUTBOX_RELAY_STORE) private readonly store: IOutboxRelayStore,
    @Inject(EVENT_SERIALIZER) private readonly serializer: EventSerializer,
    @Inject(EVENT_PUBLISHER) private readonly publisher: EventPublisher,
    @Inject(OUTBOX_RELAY_SETTINGS) private readonly settings: OutboxRelaySettings,
    private readonly status: OutboxRelayStatus,
  ) {}

  onApplicationBootstrap(): void {
    this.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  start(): void {
    if (this.loop !== undefined) {
      return;
    }
    this.status.started();
    this.loop = this.runLoop();
  }

  /** Graceful stop: the current row finishes and the pass commits what it published. */
  async stop(): Promise<void> {
    this.stopSignal.abort();
    await this.loop;
    this.loop = undefined;
    this.status.stopped();
    await this.publisher.close();
  }

  /**
   * One polling pass. `signal` is a graceful stop: the pass ends after the row in flight and
   * commits the marks made so far. A thrown error (including a dropped connection) rolls the
   * whole claim back, leaving every row of the batch PENDING.
   */
  async runOnce(signal?: AbortSignal): Promise<RelayPassResult> {
    const outcome = await this.store.claimBatch(this.settings.batchSize, async (claim) => {
      const result: RelayPassResult = { ...EMPTY_PASS, acquired: true, claimed: claim.rows.length };
      const blockedKeys = new Set<string>();
      for (const row of claim.rows) {
        if (signal?.aborted) {
          break;
        }
        if (blockedKeys.has(row.key) || row.idle_ms < backoffDelayMs(row.attempt_count, this.settings.retryBaseMs, this.settings.retryMaxMs)) {
          blockedKeys.add(row.key);
          result.deferred += 1;
          continue;
        }
        try {
          await this.send(row);
        } catch (error) {
          blockedKeys.add(row.key);
          const attempts = row.attempt_count + 1;
          const terminal = attempts >= this.settings.maxAttempts;
          await claim.recordFailure(row.id, attempts, terminal);
          result.failed += 1;
          result.exhausted += terminal ? 1 : 0;
          this.logger.warn({ eventId: row.id, topic: row.topic, attempts, terminal, err: errorText(error) }, 'outbox publish failed');
          continue;
        }
        if (await claim.markPublished(row.id)) {
          result.published += 1;
        } else {
          this.logger.warn({ eventId: row.id }, 'outbox row was no longer PENDING when marked published');
        }
      }
      return result;
    });
    return outcome.acquired ? outcome.result : EMPTY_PASS;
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
        this.status.passCompleted(pass.acquired, pass.published, new Date());
        if (pass.published > 0 && pass.claimed >= this.settings.batchSize) {
          pauseMs = 0; // a full batch went out: more is likely waiting
        }
      } catch (error) {
        this.status.passFailed(error, new Date());
        this.logger.error({ err: errorText(error) }, 'outbox relay pass failed');
      }
      if (pauseMs > 0 && !signal.aborted) {
        await sleep(pauseMs, undefined, { signal }).catch(() => undefined); // aborted: leave the loop
      }
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
