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

/** Default report cache window. A healthcheck every few seconds must not become a probe storm. */
export const DEFAULT_HEALTH_CACHE_MS = 2000;

interface CachedReport {
  report: HealthReport;
  expiresAt: number;
}

/**
 * Runs every probe in parallel, each under HEALTH_PROBE_TIMEOUT_MS and all under
 * HEALTH_TOTAL_TIMEOUT_MS, and folds the results into `ok` / `degraded` / `down`
 * (api-design/health.md). It never throws and never leaves a request hanging: a probe past its
 * budget is `down` with reason `timeout`.
 *
 * Concurrent callers share ONE in-flight run (single-flight), and a finished report is reused for
 * HEALTH_CACHE_MS, so N callers within the window cost one round of probes, not N. The cache is a
 * short, bounded staleness (2 s by default) traded for protecting the dependencies; 0 disables it.
 */
@Injectable()
export class HealthService implements OnApplicationShutdown {
  private inFlight: Promise<HealthReport> | undefined;
  private cached: CachedReport | undefined;

  constructor(
    @Inject(HEALTH_PROBES) private readonly probes: readonly DependencyProbe[],
    @Inject(HEALTH_OPTIONS) private readonly options: HealthOptions,
  ) {}

  /** Clock used by the report cache; replaced in tests. */
  now: () => number = Date.now;

  checkAll(): Promise<HealthReport> {
    const cacheMs = this.options.cacheMs ?? DEFAULT_HEALTH_CACHE_MS;
    if (cacheMs > 0 && this.cached !== undefined && this.cached.expiresAt > this.now()) {
      return Promise.resolve(this.cached.report);
    }
    this.inFlight ??= this.runAll().then(
      (report) => {
        this.inFlight = undefined;
        if (cacheMs > 0) {
          this.cached = { report, expiresAt: this.now() + cacheMs };
        }
        return report;
      },
      (error: unknown) => {
        this.inFlight = undefined;
        throw error;
      },
    );
    return this.inFlight;
  }

  private async runAll(): Promise<HealthReport> {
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
