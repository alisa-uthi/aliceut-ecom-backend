import { setTimeout as sleepFor } from 'node:timers/promises';

import { Logger } from '@nestjs/common';

import type { EventEnvelope } from '@lib/contracts';

import type { DeadLetterReason, DeadLetterSink } from './dead-letter';
import type { EnvelopeDecoder } from './envelope-decoder';
import { handleOnce, type HandleOutcome } from '../idempotency/idempotent-handler';
import type { IProcessedEventStore } from '../idempotency/processed-event.types';
import { isInfrastructureError } from '../relay/infrastructure-error';
import { backoffDelayMs } from '../relay/retry-backoff';


export type ProcessOutcome = HandleOutcome | 'DEAD_LETTERED';

export interface RawMessage {
  topic: string;
  partition: number;
  offset: string;
  key: Buffer | null;
  value: Buffer | null;
}

export interface ProcessorSettings {
  /** SEARCH_CONSUMER_RETRY_BASE_MS / _MAX_MS: backoff between attempts of one message. */
  retryBaseMs: number;
  retryMaxMs: number;
  /** SEARCH_CONSUMER_RETRY_WINDOW_MS: how long one message may keep retrying before it is dead-lettered. */
  retryWindowMs: number;
}

export interface ProcessorDeps {
  group: string;
  decoder: EnvelopeDecoder;
  store: IProcessedEventStore;
  handle(event: EventEnvelope): Promise<void>;
  deadLetter: DeadLetterSink;
  settings: ProcessorSettings;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** A SearchIndexingError says so itself; anything else counts when it is an infrastructure failure. */
function isRetryable(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'retryable' in error) {
    return error.retryable === true;
  }
  return isInfrastructureError(error);
}

/** Errors from the dedupe store are outages of Postgres, never faults of the message, so they always retry. */
class StoreUnavailableError extends Error {
  readonly retryable = true;
  constructor(operation: string, cause: unknown) {
    super(`processed_event store ${operation} failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'StoreUnavailableError';
  }
}

function retryingStore(store: IProcessedEventStore): IProcessedEventStore {
  return {
    has: (key) => store.has(key).catch((error: unknown) => Promise.reject(new StoreUnavailableError('has', error))),
    markProcessed: (key) => store.markProcessed(key).catch((error: unknown) => Promise.reject(new StoreUnavailableError('markProcessed', error))),
  };
}

/** Name and, for an Elasticsearch answer, the HTTP status: all that is safe to log above debug (the message may carry a response-body slice or driver text). */
function summarize(error: unknown): { errorName: string; status?: number } {
  const errorName = error instanceof Error ? error.name : typeof error;
  const status = typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number' ? error.status : undefined;
  return status === undefined ? { errorName } : { errorName, status };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One message through the consumer template of kafka-events.md section 4: decode, dedupe on
 * event_id, side effect, record. Retryable failures retry in place (the partition waits, which is
 * what "writes queue and retry" means) for at most the retry window; a non-retryable failure or a
 * spent window sends the original bytes to `<group>.dlq`. A failure NEVER writes a processed_event
 * row, so replaying a dead letter is not skipped. Returning means the caller may commit the offset.
 */
export class MessageProcessor {
  private readonly logger: Logger;
  private stopping = false;
  private readonly store: IProcessedEventStore;

  constructor(private readonly deps: ProcessorDeps) {
    this.store = retryingStore(deps.store);
    this.logger = new Logger(`${MessageProcessor.name}:${deps.group}`);
  }

  /** Called on shutdown: a message mid-retry is then left uncommitted instead of dead-lettered. */
  stop(): void {
    this.stopping = true;
  }

  async process(message: RawMessage, heartbeat: () => Promise<void>): Promise<ProcessOutcome> {
    const { group, decoder, settings } = this.deps;
    const store = this.store;
    const sleep = this.deps.sleep ?? (async (ms: number) => void (await sleepFor(ms)));
    const now = this.deps.now ?? Date.now;

    if (message.value === null || message.value.length === 0) {
      await this.deadLetter(message, 'EMPTY_MESSAGE', new Error('The message has no value'), 0);
      return 'DEAD_LETTERED';
    }
    const value = message.value;
    const startedAt = now();
    let failures = 0;

    for (;;) {
      try {
        const event = await decoder.decode(value);
        return await handleOnce(store, group, event.event_id, () => this.deps.handle(event));
      } catch (error) {
        failures += 1;
        if (!isRetryable(error)) {
          await this.deadLetter(message, 'NON_RETRYABLE', error, failures);
          return 'DEAD_LETTERED';
        }
        if (this.stopping) {
          throw error;
        }
        const remainingWindow = settings.retryWindowMs - (now() - startedAt);
        if (remainingWindow <= 0) {
          await this.deadLetter(message, 'RETRY_WINDOW_EXHAUSTED', error, failures);
          return 'DEAD_LETTERED';
        }
        this.logger.warn({
          message: 'search consumer attempt failed; retrying',
          context: { group, topic: message.topic, partition: message.partition, offset: message.offset, failures, ...summarize(error) },
        });
        this.logger.debug({ message: 'attempt error text', context: { group, offset: message.offset, failures, error: describe(error) } });
        await heartbeat();
        // never sleep past the window: the next attempt is the last one
        await sleep(Math.min(backoffDelayMs(failures, settings.retryBaseMs, settings.retryMaxMs), remainingWindow));
      }
    }
  }

  private async deadLetter(message: RawMessage, reason: DeadLetterReason, cause: unknown, attempts: number): Promise<void> {
    await this.deps.deadLetter.send({
      group: this.deps.group,
      sourceTopic: message.topic,
      partition: message.partition,
      offset: message.offset,
      key: message.key,
      value: message.value,
      reason,
      error: describe(cause),
      attempts,
    });
    this.logger.error({
      message: 'search consumer dead-lettered a message',
      context: { group: this.deps.group, topic: message.topic, partition: message.partition, offset: message.offset, reason, ...summarize(cause) },
    });
    // The full text (it may hold an Elasticsearch response-body slice or driver text) stays at debug.
    this.logger.debug({ message: 'dead-lettered message error text', context: { group: this.deps.group, offset: message.offset, error: describe(cause) } });
  }
}
