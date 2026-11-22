import type { INestApplication } from '@nestjs/common';

import { MetricsRegistry } from './metrics.registry';

/** The slice of an Express response the scrape handler uses. */
interface ScrapeResponse {
  setHeader(name: string, value: string): unknown;
  status(code: number): { send(body: string): unknown };
}

type ScrapeHandler = (request: unknown, response: ScrapeResponse) => Promise<void>;

interface RouteAdapter {
  get(path: string, handler: ScrapeHandler): unknown;
}

/**
 * Serves Prometheus text format at `path`, OUTSIDE the global prefix and the API version: the whole
 * path is `/metrics`, never `/api/v1/metrics` (health.md "METRICS_PATH is outside the global
 * prefix"; the scrape config holds the path as a literal).
 *
 * It is a raw HTTP route on the adapter, not a Nest controller, which is what keeps it out of the
 * prefix, the versioning, the global guards, the OpenAPI document and the per-request log line (a
 * scrape every 15 s would otherwise write one). Unauthenticated, like the health route: Prometheus
 * scrapes it over the container network.
 *
 * Call it after the global configuration and before `app.listen`/`init`.
 */
export function mountMetricsRoute(app: INestApplication, path: string, registry: MetricsRegistry): void {
  const adapter = app.getHttpAdapter() as unknown as RouteAdapter;
  adapter.get(path, async (_request, response) => {
    const { status, contentType, body } = await registry.render();
    response.setHeader('Content-Type', contentType);
    response.status(status).send(body);
  });
}
