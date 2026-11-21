import type { PingPort } from '../health.types';

export type FetchFn = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<{
  status: number;
  ok: boolean;
  json?: () => Promise<unknown>;
  body?: { cancel: () => Promise<void> } | null;
}>;

const defaultFetch: FetchFn = (url, init) => fetch(url, init);

/** Joins a base URL and an absolute path without doubling or dropping the slash. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}

/** MINIO_ENDPOINT is a bare host in the api env table and a full URL in compose; accept both. */
export function normaliseMinioEndpoint(endpoint: string, defaultPort = 9000): string {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `http://${endpoint}`;
  const url = new URL(withScheme);
  if (url.port === '') {
    url.port = String(defaultPort);
  }
  return url.origin;
}

/**
 * GET `path` on `baseUrl`; any 2xx is up. Anything else throws a status-only error, so the
 * resulting `reason` can never carry the URL.
 */
export class HttpPing implements PingPort {
  constructor(
    private readonly baseUrl: string,
    private readonly path: string,
    private readonly fetchFn: FetchFn = defaultFetch,
    private readonly accept?: (body: unknown) => boolean,
  ) {}

  async ping(signal: AbortSignal): Promise<void> {
    const response = await this.fetchFn(joinUrl(this.baseUrl, this.path), { signal });
    if (!response.ok) {
      await discard(response);
      throw new Error(`unexpected HTTP status ${response.status}`);
    }
    if (this.accept && response.json) {
      const body = await response.json();
      if (!this.accept(body)) {
        throw new Error('unhealthy response');
      }
      return;
    }
    await discard(response);
  }
}

/**
 * An unread response body keeps its socket busy until it is garbage collected. Cancelling it hands
 * the connection back at once, which matters when the probe runs every few seconds.
 */
async function discard(response: { body?: { cancel: () => Promise<void> } | null }): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best effort: the response is already decided.
  }
}

/** Elasticsearch `GET /_cluster/health`: green and yellow are up, red is down (health.md). */
export function elasticsearchPing(node: string, fetchFn?: FetchFn): HttpPing {
  return new HttpPing(node, '/_cluster/health', fetchFn, (body) => {
    const status = typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['status'] : undefined;
    return status === 'green' || status === 'yellow';
  });
}

/** Confluent Schema Registry `GET /subjects`. */
export function schemaRegistryPing(url: string, fetchFn?: FetchFn): HttpPing {
  return new HttpPing(url, '/subjects', fetchFn);
}

/** MinIO liveness `GET /minio/health/live`. */
export function minioPing(endpoint: string, fetchFn?: FetchFn): HttpPing {
  return new HttpPing(normaliseMinioEndpoint(endpoint), '/minio/health/live', fetchFn);
}
