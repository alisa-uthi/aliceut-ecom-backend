/** Health probe contracts (api-design/health.md). Types and tokens only. */

export type CheckState = 'up' | 'down';
export type HealthStatus = 'ok' | 'degraded' | 'down';

/** One entry of `checks`. `reason` is already sanitised and at most REASON_MAX_LENGTH characters. */
export interface CheckReport {
  state: CheckState;
  fatal: boolean;
  reason?: string;
  /** Check-specific, non-secret detail (counts, timestamps). Never a host, port or credential. */
  [detail: string]: unknown;
}

export interface HealthReport {
  status: HealthStatus;
  checks: Record<string, CheckReport>;
}

/** What a probe may return. Returning nothing means `up`; throwing means `down`. */
export interface ProbeOutcome {
  state: CheckState;
  reason?: string;
  detail?: Record<string, unknown>;
}

/**
 * Port for one health check. The HealthService runs every probe in parallel under a timeout and
 * aborts `signal` when the budget is spent, so an adapter that can cancel should. Tests supply
 * fakes of this port; the real adapters live in `./adapters`.
 */
export interface DependencyProbe {
  /** Key in `checks`, e.g. `postgres`, `schemaRegistry`. */
  readonly name: string;
  readonly fatal: boolean;
  check(signal: AbortSignal): Promise<ProbeOutcome | undefined>;
  close?(): Promise<void>;
}

/** Narrow client port: one round trip that proves the dependency answers. */
export interface PingPort {
  ping(signal: AbortSignal): Promise<void>;
  close?(): Promise<void>;
}

export interface HealthOptions {
  probeTimeoutMs: number;
  totalTimeoutMs: number;
  /** HEALTH_CACHE_MS: a finished report is reused for this long; 0 disables the cache. Default 2000. */
  cacheMs?: number | undefined;
}

export const HEALTH_PROBES = Symbol('HEALTH_PROBES');
export const HEALTH_OPTIONS = Symbol('HEALTH_OPTIONS');

export const REASON_MAX_LENGTH = 200;
export const TIMEOUT_REASON = 'timeout';
