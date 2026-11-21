import { Injectable } from '@nestjs/common';

import type { DependencyProbe, ProbeOutcome } from './health.types';

/** The shortest-interval scheduled job's heartbeat (health.md: `scheduler`). */
export interface SchedulerStateSource {
  registeredJobs(): number;
  /** Last tick of the shortest-interval job; undefined before the first tick. */
  lastTickAt(): Date | undefined;
}

export interface ConsumerGroupStateSource {
  readonly group: string;
  assignedPartitions(): number;
  lastEventAt(): Date | undefined;
}

export interface RelayBacklog {
  pendingCount: number;
  /** The pending count was capped: there are more rows than `pendingCount`. */
  pendingCountCapped?: boolean;
  failedCountCapped?: boolean;
  oldestPendingAgeMs: number;
  failedCount: number;
  oldestFailedAgeMs: number;
}

/** The outbox relay's lock and backlog (health.md: `outboxRelay`). */
export interface RelayStateSource {
  lockHeld(): boolean;
  backlog(): Promise<RelayBacklog>;
}

/**
 * The seam the workers health probe reads and the components of other tasks register against:
 * the scheduler, every consumer group and the outbox relay each call one `register*` method
 * when they start. Until they do, the probe reports them as not started rather than healthy.
 */
@Injectable()
export class WorkerStateRegistry {
  private schedulerSource: SchedulerStateSource | undefined;
  private relaySource: RelayStateSource | undefined;
  private readonly consumerSources = new Map<string, ConsumerGroupStateSource>();

  registerScheduler(source: SchedulerStateSource): void {
    this.schedulerSource = source;
  }

  /** Registering a group again replaces it, so a restarted consumer does not duplicate. */
  registerConsumerGroup(source: ConsumerGroupStateSource): void {
    this.consumerSources.set(source.group, source);
  }

  registerRelay(source: RelayStateSource): void {
    this.relaySource = source;
  }

  get scheduler(): SchedulerStateSource | undefined {
    return this.schedulerSource;
  }

  get relay(): RelayStateSource | undefined {
    return this.relaySource;
  }

  get consumerGroups(): readonly ConsumerGroupStateSource[] {
    return [...this.consumerSources.values()];
  }
}

export const NOT_STARTED = 'not started';

const iso = (date: Date | undefined): string | null => (date ? date.toISOString() : null);

/**
 * `scheduler` (fatal): down when the shortest-interval job has not ticked within the stale
 * window. A scheduler that never registered (or registered no job) is `down` with reason
 * `not started`: silence is not health.
 */
export class SchedulerProbe implements DependencyProbe {
  readonly name = 'scheduler';
  readonly fatal = true;

  constructor(
    private readonly registry: WorkerStateRegistry,
    private readonly staleMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  check(): Promise<ProbeOutcome> {
    const source = this.registry.scheduler;
    if (!source) {
      return Promise.resolve({ state: 'down', reason: NOT_STARTED, detail: { registeredJobs: 0, lastTickAt: null } });
    }
    const registeredJobs = source.registeredJobs();
    const lastTick = source.lastTickAt();
    const detail = { registeredJobs, lastTickAt: iso(lastTick) };
    if (registeredJobs === 0) {
      return Promise.resolve({ state: 'down', reason: NOT_STARTED, detail });
    }
    const stale = lastTick === undefined || this.now() - lastTick.getTime() > this.staleMs;
    return Promise.resolve(
      stale ? { state: 'down', reason: 'no tick within WORKERS_SCHEDULER_STALE_MS', detail } : { state: 'up', detail },
    );
  }
}

/**
 * `consumers` (fatal): down when no group is registered (`not started`) or any declared group holds no partition. `lastEventAt` is reported
 * and never fails the check: a quiet topic is normal. No groups declared means nothing to fail.
 */
export class ConsumersProbe implements DependencyProbe {
  readonly name = 'consumers';
  readonly fatal = true;

  constructor(private readonly registry: WorkerStateRegistry) {}

  check(): Promise<ProbeOutcome> {
    const groups = this.registry.consumerGroups.map((source) => ({
      group: source.group,
      assignedPartitions: source.assignedPartitions(),
      lastEventAt: iso(source.lastEventAt()),
    }));
    const detail = { groups };
    if (groups.length === 0) {
      return Promise.resolve({ state: 'down', reason: NOT_STARTED, detail });
    }
    const unassigned = groups.filter((entry) => entry.assignedPartitions < 1).map((entry) => entry.group);
    return Promise.resolve(
      unassigned.length > 0
        ? { state: 'down', reason: `no partition assigned: ${unassigned.join(', ')}`, detail }
        : { state: 'up', detail },
    );
  }
}

/**
 * `outboxRelay` (non-fatal): `down`, hence `degraded`, when this process does not hold the relay
 * lock OR any outbox row is FAILED. `lockHeld` is the relay's own report: the lock is transaction
 * scoped, so it reads true only while the last pass acquired it. A FAILED row is an event that
 * never reached Kafka and blocks its aggregate until re-driven, so it must be visible. The spec
 * (health.md) names only the lock; the FAILED condition is an addition and stays non-fatal for the
 * same reason the lock does: a restart cures neither. A relay that never registered is `down`.
 */
export class OutboxRelayProbe implements DependencyProbe {
  readonly name = 'outboxRelay';
  readonly fatal = false;

  constructor(private readonly registry: WorkerStateRegistry) {}

  async check(): Promise<ProbeOutcome> {
    const source = this.registry.relay;
    if (!source) {
      return { state: 'down', reason: NOT_STARTED, detail: { lockHeld: false } };
    }
    const lockHeld = source.lockHeld();
    const backlog = await source.backlog();
    const detail = {
      lockHeld,
      pendingCount: backlog.pendingCount,
      oldestPendingAgeMs: backlog.oldestPendingAgeMs,
      failedCount: backlog.failedCount,
      oldestFailedAgeMs: backlog.oldestFailedAgeMs,
      // Present only when a count hit its cap, so the usual response keeps its documented shape.
      ...(backlog.pendingCountCapped === true ? { pendingCountCapped: true } : {}),
      ...(backlog.failedCountCapped === true ? { failedCountCapped: true } : {}),
    };
    if (!lockHeld) {
      return { state: 'down', reason: 'advisory lock not held', detail };
    }
    if (backlog.failedCount > 0) {
      return { state: 'down', reason: `${backlog.failedCount} outbox rows FAILED; re-drive with npm run outbox:redrive`, detail };
    }
    return { state: 'up', detail };
  }
}
