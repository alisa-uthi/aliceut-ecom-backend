import { Injectable, Logger } from '@nestjs/common';
import { collectDefaultMetrics, Gauge, Registry } from 'prom-client';

/** Every metric carries this prefix (observability.md 6). */
export const METRIC_PREFIX = 'aliceut_';

/**
 * The ONLY label any metric may carry in V1 (observability.md 6: cardinality is a contract). It is
 * the consumer group, a set fixed by the event catalogue. A user, order, offer, product or
 * correlation id as a label would create one time series per entity and take the server down.
 */
export const ALLOWED_LABEL_NAMES: readonly string[] = ['consumer_group'];

/** A collect callback that runs longer than this is abandoned, so a scrape can never hang on it. */
export const COLLECT_TIMEOUT_MS = 1500;

export class MetricLabelError extends Error {}

/** One Prometheus text-format response. */
export interface MetricsResponse {
  contentType: string;
  body: string;
}

export interface GaugeOptions {
  name: string;
  help: string;
  labelNames?: readonly string[];
  /**
   * Called on every scrape to refresh the gauge. It must read an in-memory or cached value: a scrape
   * must never trigger its own full-table query. A rejection or a slow call leaves the last good
   * value in place (see `collectSafely`).
   */
  collect?: (gauge: Gauge<string>) => Promise<void> | void;
}

/**
 * Prometheus registry for one process (api or workers). Owns the default process metrics and every
 * gauge, enforces the `aliceut_` prefix and the label allow-list at registration time, and renders
 * the exposition text.
 *
 * A scrape never throws and never hangs: each gauge's `collect` is time-boxed and its failure is
 * contained, so one broken source costs that one gauge its freshness (it keeps its last good value)
 * rather than the whole response.
 */
@Injectable()
export class MetricsRegistry {
  private readonly logger = new Logger(MetricsRegistry.name);
  private readonly registry = new Registry();
  private readonly gauges = new Map<string, Gauge<string>>();
  private defaultsEnabled = false;

  /** Process metrics (event loop, memory, GC, handles) under the aliceut_ prefix. Idempotent. */
  enableDefaultMetrics(): void {
    if (this.defaultsEnabled) {
      return;
    }
    this.defaultsEnabled = true;
    collectDefaultMetrics({ register: this.registry, prefix: METRIC_PREFIX });
  }

  /** Registers a gauge. Throws on a name without the prefix, a label outside the allow-list, or a duplicate. */
  gauge(options: GaugeOptions): Gauge<string> {
    if (!options.name.startsWith(METRIC_PREFIX)) {
      throw new MetricLabelError(`Metric "${options.name}" must start with "${METRIC_PREFIX}".`);
    }
    const labelNames = [...(options.labelNames ?? [])];
    for (const label of labelNames) {
      if (!ALLOWED_LABEL_NAMES.includes(label)) {
        throw new MetricLabelError(
          `Metric "${options.name}" uses label "${label}"; the only allowed label is ${ALLOWED_LABEL_NAMES.join(', ')} (observability.md 6).`,
        );
      }
    }
    if (this.gauges.has(options.name)) {
      throw new MetricLabelError(`Metric "${options.name}" is already registered.`);
    }
    const { collect } = options;
    // prom-client invokes `collect` with the gauge as `this`, which is how the callback reaches it.
    const runCollect = (target: Gauge<string>, fn: NonNullable<GaugeOptions['collect']>): Promise<void> =>
      this.collectSafely(options.name, target, fn);
    const gauge: Gauge<string> = new Gauge<string>({
      name: options.name,
      help: options.help,
      labelNames,
      registers: [this.registry],
      ...(collect === undefined
        ? {}
        : {
            async collect(this: Gauge<string>): Promise<void> {
              await runCollect(this, collect);
            },
          }),
    });
    if (collect !== undefined && labelNames.length === 0) {
      // prom-client starts an unlabelled gauge at 0. A gauge refreshed by `collect` has no value
      // until its source answers: an absent series means "not running", a 0 would read as "running
      // and empty" (a relay that never started would look like a drained outbox).
      // reset() would re-seed an unlabelled gauge at 0 itself, so the seeded value is removed instead.
      gauge.remove();
    }
    this.gauges.set(options.name, gauge);
    return gauge;
  }

  /** The exposition text of every registered metric. Never throws. */
  async render(): Promise<MetricsResponse> {
    try {
      return { contentType: this.registry.contentType, body: await this.registry.metrics() };
    } catch (error) {
      // A broken metric must not turn a scrape into a 500 for every other metric.
      this.logger.warn({ err: error instanceof Error ? error.message : String(error) }, 'metrics render failed');
      return { contentType: this.registry.contentType, body: '' };
    }
  }

  names(): string[] {
    return [...this.gauges.keys()];
  }

  /** Runs one collect callback under a deadline, swallowing its failure. The gauge keeps its last value. */
  private async collectSafely(name: string, gauge: Gauge<string>, collect: NonNullable<GaugeOptions['collect']>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), COLLECT_TIMEOUT_MS);
    });
    try {
      const outcome = await Promise.race([Promise.resolve(collect(gauge)).then(() => 'done' as const), deadline]);
      if (outcome === 'timeout') {
        this.logger.warn({ metric: name }, 'metric collect timed out; keeping the last value');
      }
    } catch (error) {
      this.logger.warn({ metric: name, err: error instanceof Error ? error.message : String(error) }, 'metric collect failed; keeping the last value');
    } finally {
      clearTimeout(timer);
    }
  }
}
