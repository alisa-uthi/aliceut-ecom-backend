import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';

import { describeError } from './describe-error';
import {
  HEALTH_OPTIONS,
  HEALTH_PROBES,
  REASON_MAX_LENGTH,
  TIMEOUT_REASON,
  type CheckReport,
  type DependencyProbe,
  type HealthOptions,
  type HealthReport,
  type HealthStatus,
  type ProbeOutcome,
} from './health.types';

const TIMED_OUT = Symbol('timed-out');

/**
 * Runs every probe in parallel, each under HEALTH_PROBE_TIMEOUT_MS and all under
 * HEALTH_TOTAL_TIMEOUT_MS, and folds the results into `ok` / `degraded` / `down`
 * (api-design/health.md). It never throws and never leaves a request hanging: a probe past its
 * budget is `down` with reason `timeout`.
 */
@Injectable()
export class HealthService implements OnApplicationShutdown {
  constructor(
    @Inject(HEALTH_PROBES) private readonly probes: readonly DependencyProbe[],
    @Inject(HEALTH_OPTIONS) private readonly options: HealthOptions,
  ) {}

  async checkAll(): Promise<HealthReport> {
    const total = new AbortController();
    const totalTimer = setTimeout(() => total.abort(), this.options.totalTimeoutMs);
    try {
      const entries = await Promise.all(
        this.probes.map(async (probe): Promise<[string, CheckReport]> => [probe.name, await this.run(probe, total.signal)]),
      );
      const checks: Record<string, CheckReport> = Object.fromEntries(entries);
      return { status: HealthService.statusOf(Object.values(checks)), checks };
    } finally {
      clearTimeout(totalTimer);
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.probes.map(async (probe) => probe.close?.()));
  }

  static statusOf(checks: readonly CheckReport[]): HealthStatus {
    if (checks.some((check) => check.fatal && check.state === 'down')) {
      return 'down';
    }
    return checks.some((check) => check.state === 'down') ? 'degraded' : 'ok';
  }

  private async run(probe: DependencyProbe, overall: AbortSignal): Promise<CheckReport> {
    const own = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<typeof TIMED_OUT>((resolve) => {
      const expire = (): void => {
        own.abort();
        resolve(TIMED_OUT);
      };
      timer = setTimeout(expire, this.options.probeTimeoutMs);
      if (overall.aborted) {
        expire();
      } else {
        overall.addEventListener('abort', expire, { once: true });
      }
    });
    try {
      const outcome = await Promise.race([probe.check(own.signal), expiry]);
      return outcome === TIMED_OUT ? this.down(probe, TIMEOUT_REASON) : this.fromOutcome(probe, outcome);
    } catch (error) {
      return this.down(probe, describeError(error));
    } finally {
      clearTimeout(timer);
    }
  }

  private fromOutcome(probe: DependencyProbe, outcome: ProbeOutcome | undefined): CheckReport {
    const report: CheckReport = { state: outcome?.state ?? 'up', fatal: probe.fatal, ...outcome?.detail };
    if (outcome?.reason !== undefined) {
      report.reason = outcome.reason.slice(0, REASON_MAX_LENGTH);
    }
    return report;
  }

  private down(probe: DependencyProbe, reason: string): CheckReport {
    return { state: 'down', fatal: probe.fatal, reason };
  }
}
