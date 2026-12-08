import type { DynamicModule, INestApplication, Type } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';

import { configureApp, type ConfigureAppOptions } from '../http/configure-app';
import { configureObservability } from '../http/configure-observability';

export interface BootstrapEntryOptions {
  /** Config key holding the listen port (e.g. 'PORT_OUTBOX_RELAY'). */
  portKey: string;
  /** Config key holding the metrics route path (e.g. 'METRICS_PATH'). */
  metricsPathKey: string;
  /**
   * Mounts the metrics route at the configured path. Injected so libs/shared stays free of a
   * libs/platform dependency: callers pass `(app, path) => mountMetricsRoute(app, path, app.get(MetricsRegistry))`.
   */
  mountMetrics: (app: INestApplication, path: string) => void;
  /** Options for `configureApp` (CORS origins). Receives the ConfigService; omit for no browser origins. */
  appOptions?: (config: ConfigService) => ConfigureAppOptions;
  /** Runs after the metrics route is mounted and before `listen` (e.g. Swagger). */
  beforeListen?: (app: INestApplication, config: ConfigService) => void;
}

/**
 * Shared process bootstrap: buffered logger, observability, global app config, the metrics route
 * outside the prefix and version, shutdown hooks, then listen. Returns the listening app.
 */
export async function bootstrapEntry(rootModule: Type<unknown> | DynamicModule, options: BootstrapEntryOptions): Promise<INestApplication> {
  const app = await NestFactory.create(rootModule, { bufferLogs: true });
  const logger = configureObservability(app);
  const config = app.get(ConfigService);
  configureApp(app, logger, options.appOptions?.(config));
  options.mountMetrics(app, config.getOrThrow<string>(options.metricsPathKey));
  options.beforeListen?.(app, config);

  app.enableShutdownHooks();
  await app.listen(config.getOrThrow<number>(options.portKey));
  return app;
}
