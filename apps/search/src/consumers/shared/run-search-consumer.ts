import { setTimeout as sleepFor } from 'node:timers/promises';

import type { DynamicModule, INestApplication } from '@nestjs/common';

import { MetricsRegistry, mountMetricsRoute } from '@lib/platform';
import { bootstrapEntry } from '@lib/shared';

export const START_JITTER_MAX_MS = 3000;

export interface RunSearchConsumerOptions {
  /** Upper bound of the random start delay. 0 disables it. */
  jitterMaxMs?: number;
  /** [0, 1); injectable so specs are deterministic. */
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The random pause before a consumer process starts: twelve containers starting together must not hit Postgres, Elasticsearch and the brokers in one burst. */
export function startJitterMs(options: RunSearchConsumerOptions = {}): number {
  return Math.floor((options.random ?? Math.random)() * (options.jitterMaxMs ?? START_JITTER_MAX_MS));
}

/**
 * Boots one search consumer process. `buildRootModule` is called after the start jitter, so the environment is only
 * loaded and validated when the process really starts. Same prefix, versioning, pipe and filter as `api`, so the probe path is
 * /api/v1/health. No origins: a consumer serves no browser. The metrics route sits outside the prefix and the version.
 */
export async function runSearchConsumer(buildRootModule: () => DynamicModule, options: RunSearchConsumerOptions = {}): Promise<INestApplication> {
  const delay = startJitterMs(options);
  if (delay > 0) {
    await (options.sleep ?? ((ms: number) => sleepFor(ms)))(delay);
  }
  return bootstrapEntry(buildRootModule(), {
    portKey: 'PORT_SEARCH_CONSUMER',
    metricsPathKey: 'METRICS_PATH',
    mountMetrics: (app, path) => mountMetricsRoute(app, path, app.get(MetricsRegistry)),
  });
}
