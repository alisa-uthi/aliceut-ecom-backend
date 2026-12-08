import 'reflect-metadata';

import { MetricsRegistry, mountMetricsRoute } from '@lib/platform';
import { bootstrapEntry } from '@lib/shared';

import { OutboxRelayAppModule } from './outbox-relay.module';

// Entry of the `outbox-relay` image: the one relay for every domain's outbox rows. Same prefix, versioning and filter as
// the other processes, so the probe path is /api/v1/health. No origins: the relay serves no browser. The metrics route
// sits outside the prefix and the version.
void bootstrapEntry(OutboxRelayAppModule, {
  portKey: 'PORT_OUTBOX_RELAY',
  metricsPathKey: 'METRICS_PATH',
  mountMetrics: (app, path) => mountMetricsRoute(app, path, app.get(MetricsRegistry)),
});
