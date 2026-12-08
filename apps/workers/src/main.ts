import 'reflect-metadata';

import { MetricsRegistry, mountMetricsRoute } from '@lib/platform';
import { bootstrapEntry } from '@lib/shared';

import { WorkersModule } from './workers.module';

// Same prefix, versioning, pipe and filter as `api`, so the probe path is /api/v1/health.
// No origins: workers serves no browser. The metrics route sits outside the prefix and the version
// (health.md, observability.md 6).
void bootstrapEntry(WorkersModule, {
  portKey: 'PORT_WORKERS',
  metricsPathKey: 'METRICS_PATH',
  mountMetrics: (app, path) => mountMetricsRoute(app, path, app.get(MetricsRegistry)),
});
