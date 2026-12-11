import { Injectable, Logger } from '@nestjs/common';
import { collectDefaultMetrics, Counter, Gauge, Registry } from 'prom-client';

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

/**
 * Counts collect callbacks that failed or timed out. It has NO labels on purpose: observability.md 6
 * allows only `consumer_group`, and "which gauge failed" is in the log line (`metric`), where an
 * identifier belongs. NOTE: this name is not in health.md's gauge inventory; it is an addition that the
 * spec must list.
 */
export const COLLECT_ERRORS_METRIC = 'aliceut_metrics_collect_errors_total';

/** One Prometheus text-format response. `status` is 200, or 500 when the exposition itself failed. */
export interface MetricsResponse {
  status: number;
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
  private readonly counters = new Map<string, Counter<string>>();
  /** Collect callbacks, run by render() before the exposition so the error counter is read AFTER them. */
  private readonly collectors: Array<{ name: string; gauge: Gauge<string>; collect: NonNullable<GaugeOptions['collect']> }> = [];
  private readonly collectErrors = new Counter({
    name: COLLECT_ERRORS_METRIC,
    help: 'Gauge collect callbacks that failed or timed out; the affected series is absent from that scrape',
    registers: [this.registry],
  });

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
    const gauge: Gauge<string> = new Gauge<string>({ name: options.name, help: options.help, labelNames, registers: [this.registry] });
    if (collect !== undefined) {
      this.collectors.push({ name: options.name, gauge, collect });
    }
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

  /**
   * The exposition text of every registered metric, after every gauge's collect has run. Never throws. A failing gauge never gets here (its
   * collect is contained), so a failure of the exposition itself is a real fault of the endpoint and
   * is answered with status 500: a 200 with an empty body would make Prometheus read "no metrics" as
   * a healthy, empty target.
   */
  async render(): Promise<MetricsResponse> {
    try {
      // prom-client renders every metric in parallel, so a collect run from inside it would still be in
      // flight when the error counter is read. Running them here first makes the counter exact.
      await Promise.all(this.collectors.map((c) => this.collectSafely(c.name, c.gauge, c.collect)));
      return { status: 200, contentType: this.registry.contentType, body: await this.registry.metrics() };
    } catch (error) {
      this.logger.error({ message: 'metrics render failed', context: { error: error instanceof Error ? error.message : String(error) } });
      return { status: 500, contentType: 'text/plain; charset=utf-8', body: 'metrics unavailable\n' };
    }
  }

  /** Registers an unlabelled counter. Same name rules as gauges; registering a name twice returns the existing counter. */
  counter(options: { name: string; help: string }): Counter<string> {
    if (!options.name.startsWith(METRIC_PREFIX)) {
      throw new MetricLabelError(`Metric "${options.name}" must start with "${METRIC_PREFIX}".`);
    }
    const existing = this.counters.get(options.name);
    if (existing !== undefined) {
      return existing;
    }
    const counter = new Counter({ name: options.name, help: options.help, registers: [this.registry] });
    this.counters.set(options.name, counter);
    return counter;
  }

  names(): string[] {
    return [...this.gauges.keys()];
  }

  /** Removes every series of a gauge and counts the failure. (reset() would re-seed an unlabelled gauge at 0.) */
  private dropSeries(gauge: Gauge<string>): void {
    this.collectErrors.inc();
    gauge.reset();
    // An unlabelled gauge is re-seeded at 0 by reset(); remove that seed so the series really is absent.
    if ((gauge as unknown as { labelNames: string[] }).labelNames.length === 0) {
      gauge.remove();
    }
  }

  /**
   * Runs one collect callback under a deadline and contains its failure. On a failure or a timeout
   * the series is REMOVED, so it is absent from the scrape: a stale value kept from the last good
   * collect would read as healthy for as long as the source stays down. The failure is counted.
   */
  private async collectSafely(name: string, gauge: Gauge<string>, collect: NonNullable<GaugeOptions['collect']>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), COLLECT_TIMEOUT_MS);
    });
    try {
      const outcome = await Promise.race([Promise.resolve(collect(gauge)).then(() => 'done' as const), deadline]);
      if (outcome === 'timeout') {
        this.dropSeries(gauge);
        this.logger.warn({ message: 'metric collect timed out; the series is absent from this scrape', context: { metric: name } });
      }
    } catch (error) {
      this.dropSeries(gauge);
      this.logger.warn({
        message: 'metric collect failed; the series is absent from this scrape',
        context: { metric: name, error: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
