import type { ProductsIndexDefinition } from '@lib/contracts';

import { ElasticsearchClient, isSuccess, type EsResponse } from './elasticsearch-client';
import { OutboundHttpError } from '../_http/outbound-http-error';

export type FetchLike = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ status: number; ok: boolean; text(): Promise<string> }>;

/** `ELASTICSEARCH_NODE` over plain HTTP: the two index calls need no client library. */
export class HttpIndexAdmin {
  private readonly client: ElasticsearchClient;

  constructor(node: string, timeoutMs = 10_000, fetchFn: FetchLike = (url, init) => fetch(url, init)) {
    this.client = new ElasticsearchClient(node, timeoutMs, fetchFn);
  }

  async getMappings(index: string): Promise<Record<string, unknown> | undefined> {
    const response = await this.call('GET', `/${index}/_mapping`);
    if (response.status === 404) {
      return undefined;
    }
    if (!isSuccess(response)) {
      throw new Error(`Elasticsearch GET /${index}/_mapping failed with HTTP ${response.status}: ${response.text}`);
    }
    const body = JSON.parse(response.text) as Record<string, { mappings?: Record<string, unknown> }>;
    return body[index]?.mappings ?? {};
  }

  async createIndex(index: string, definition: ProductsIndexDefinition): Promise<void> {
    const response = await this.call('PUT', `/${index}`, JSON.stringify(definition));
    if (isSuccess(response)) {
      return;
    }
    // Lost a race with another creator: the caller verifies the mapping that won.
    if (response.status === 400 && response.text.includes('resource_already_exists_exception')) {
      return;
    }
    throw new Error(`Elasticsearch PUT /${index} failed with HTTP ${response.status}: ${response.text}`);
  }

  private async call(method: string, path: string, body?: string): Promise<EsResponse> {
    try {
      return await this.client.requestRaw(method, path, body);
    } catch (error) {
      // This class has always surfaced the transport error itself, not a wrapper.
      throw error instanceof OutboundHttpError && error.cause !== undefined ? error.cause : error;
    }
  }
}
