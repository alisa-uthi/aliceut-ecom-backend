import 'reflect-metadata';

import { MetricsRegistry, mountMetricsRoute } from '@lib/platform';
import { bootstrapEntry } from '@lib/shared';

import { FxRefreshModule } from './fx-refresh.module';

// Entry of the `pricing-fx-refresh` image. Same prefix, versioning and filter as the other processes, so the probe
// path is /api/v1/health. No origins: a scheduler serves no browser.
void bootstrapEntry(FxRefreshModule, {
  portKey: 'PORT_PRICING_FX_REFRESH',
  metricsPathKey: 'METRICS_PATH',
  mountMetrics: (app, path) => mountMetricsRoute(app, path, app.get(MetricsRegistry)),
});
