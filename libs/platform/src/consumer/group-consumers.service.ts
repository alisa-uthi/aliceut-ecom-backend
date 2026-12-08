import { setTimeout as sleepFor } from 'node:timers/promises';

import { Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';

import type { StartableConsumer } from './kafka-group-consumer';
import type { WorkerStateRegistry } from '../health/worker-state.registry';

export interface GroupConsumersOptions {
  /** Pause before a consumer that failed to start (broker down at boot) tries again. */
  restartDelayMs: number;
  /** +/- fraction applied to `restartDelayMs` so twelve processes whose broker went down do not retry in lockstep. Default 0.2; 0 disables. */
  restartJitter?: number;
  /** [0, 1); injectable so specs are deterministic. */
  random?: () => number;
  /** Runs once at shutdown, after the consumers stopped, e.g. closing the dead-letter producer. */
  onStop?: () => Promise<void>;
}

export const DEFAULT_RESTART_JITTER = 0.2;

/** `delayMs` +/- `jitter` (a fraction), never below 1 ms. */
export function jitteredDelayMs(delayMs: number, jitter: number, random: () => number): number {
  return Math.max(1, Math.round(delayMs * (1 + jitter * (2 * random() - 1))));
}

/**
 * Owns the Kafka group consumers of one process (a search consumer process holds exactly one). They start in `onApplicationBootstrap`,
 * which Nest runs after every module's `onModuleInit`, so a host that prepares something there (the search consumers create or verify
 * the products index) is ready first. A consumer that cannot start (broker down) is retried in the background instead of
 * crashing the process, mirroring the relay's lazy connect; the health probe reports it with zero
 * assigned partitions until it joins.
 */
export class GroupConsumersService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(GroupConsumersService.name);
  private readonly starting: Array<Promise<void>> = [];
  private stopping = false;
  private readonly shutdown = new AbortController();

  constructor(
    private readonly consumers: readonly StartableConsumer[],
    private readonly registry: WorkerStateRegistry,
    private readonly options: GroupConsumersOptions,
  ) {}

  onApplicationBootstrap(): void {
    for (const consumer of this.consumers) {
      this.registry.registerConsumerGroup(consumer);
      this.starting.push(this.startUntilRunning(consumer));
    }
  }

  /** Resolves once every consumer has started or shutdown abandoned it. Used by tests. */
  async ready(): Promise<void> {
    await Promise.all(this.starting);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    this.shutdown.abort();
    const results = await Promise.allSettled(this.consumers.map((consumer) => consumer.stop()));
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn({ message: 'a search consumer failed to stop cleanly', context: { error: String(result.reason) } });
      }
    }
    // A start still in flight aborts itself once it sees the stop; let it finish before the dead-letter producer closes.
    await Promise.allSettled(this.starting);
    await this.options.onStop?.();
  }

  private async startUntilRunning(consumer: StartableConsumer): Promise<void> {
    while (!this.stopping) {
      try {
        await consumer.start();
        if (this.stopping) {
          return;
        }
        this.logger.log({ message: 'search consumer started', context: { group: consumer.group } });
        return;
      } catch (error) {
        if (this.stopping) {
          return;
        }
        const delayMs = jitteredDelayMs(this.options.restartDelayMs, this.options.restartJitter ?? DEFAULT_RESTART_JITTER, this.options.random ?? Math.random);
        this.logger.warn({
          message: 'search consumer failed to start; will retry',
          context: { group: consumer.group, error: error instanceof Error ? error.message : String(error), retryInMs: delayMs },
        });
        try {
          await sleepFor(delayMs, undefined, { signal: this.shutdown.signal });
        } catch {
          return; // aborted by shutdown: a clean exit
        }
      }
    }
  }
}
