import type { IndexAdmin } from './products-index.bootstrap';
import type { ProductsIndexDefinition } from './products-index.mapping';

export type FetchLike = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

/** `ELASTICSEARCH_NODE` over plain HTTP: the two index calls need no client library. */
export class HttpIndexAdmin implements IndexAdmin {
  constructor(
    private readonly node: string,
    private readonly timeoutMs = 10_000,
    private readonly fetchFn: FetchLike = (url, init) => fetch(url, init),
  ) {}

  async getMappings(index: string): Promise<Record<string, unknown> | undefined> {
    const response = await this.call('GET', `/${index}/_mapping`);
    if (response.status === 404) {
      return undefined;
    }
    if (!response.ok) {
      throw new Error(`Elasticsearch GET /${index}/_mapping failed with HTTP ${response.status}: ${await response.text()}`);
    }
    const body = JSON.parse(await response.text()) as Record<string, { mappings?: Record<string, unknown> }>;
    return body[index]?.mappings ?? {};
  }

  async createIndex(index: string, definition: ProductsIndexDefinition): Promise<void> {
    const response = await this.call('PUT', `/${index}`, JSON.stringify(definition));
    if (response.ok) {
      return;
    }
    const text = await response.text();
    // Lost a race with another creator: the caller verifies the mapping that won.
    if (response.status === 400 && text.includes('resource_already_exists_exception')) {
      return;
    }
    throw new Error(`Elasticsearch PUT /${index} failed with HTTP ${response.status}: ${text}`);
  }

  private call(method: string, path: string, body?: string): ReturnType<FetchLike> {
    const headers = body === undefined ? undefined : { 'content-type': 'application/json' };
    return this.fetchFn(`${this.node.replace(/\/+$/, '')}${path}`, {
      method,
      ...(headers ? { headers } : {}),
      ...(body === undefined ? {} : { body }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }
}
