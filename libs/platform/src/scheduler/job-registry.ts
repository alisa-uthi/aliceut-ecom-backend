import { Inject, Injectable, Optional } from '@nestjs/common';

import { WorkerStateRegistry, type SchedulerStateSource } from '../health/worker-state.registry';

/**
 * The scheduled jobs of this process: what the health probe counts and when the last one ticked
 * (health.md `scheduler`), and the boot guard that every job name is unique and every Postgres
 * `hashtext` of a name is distinct (cleanup-jobs.md). Named JobRegistry because `@nestjs/schedule`
 * already has a `SchedulerRegistry`.
 */
/** Test seam for the clock; production leaves it unprovided. */
export const JOB_REGISTRY_CLOCK = Symbol('JobRegistryClock');

@Injectable()
export class JobRegistry implements SchedulerStateSource {
  private readonly names: string[] = [];
  private readonly ticks = new Map<string, Date>();
  private readonly now: () => Date;

  constructor(state: WorkerStateRegistry, @Optional() @Inject(JOB_REGISTRY_CLOCK) now?: () => Date) {
    this.now = now ?? ((): Date => new Date());
    state.registerScheduler(this);
  }

  register(name: string): void {
    this.names.push(name);
  }

  recordTick(name: string): void {
    if (!this.names.includes(name)) {
      throw new Error(`Job "${name}" was never registered with the JobRegistry`);
    }
    this.ticks.set(name, this.now());
  }

  registeredJobs(): number {
    return this.names.length;
  }

  lastTickAt(): Date | undefined {
    let latest: Date | undefined;
    for (const tick of this.ticks.values()) {
      if (latest === undefined || tick.getTime() > latest.getTime()) latest = tick;
    }
    return latest;
  }

  /** `hashOf` asks Postgres (`SELECT hashtext($1)`), so the check never copies the algorithm. */
  async assertDistinctLockKeys(hashOf: (name: string) => Promise<number>): Promise<void> {
    const duplicates = [...new Set(this.names.filter((name, i) => this.names.indexOf(name) !== i))];
    if (duplicates.length > 0) {
      throw new Error(`Duplicate scheduled job name(s): ${duplicates.join(', ')}`);
    }
    const byHash = new Map<number, string>();
    for (const name of this.names) {
      const hash = await hashOf(name);
      const other = byHash.get(hash);
      if (other !== undefined) {
        throw new Error(`Scheduled jobs "${other}" and "${name}" share the advisory-lock hashtext ${hash}`);
      }
      byHash.set(hash, name);
    }
  }
}
