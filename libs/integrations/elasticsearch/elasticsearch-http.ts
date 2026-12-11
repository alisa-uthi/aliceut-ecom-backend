import { SearchIndexingError } from '@lib/contracts';

import { ElasticsearchClient } from './elasticsearch-client';
import type { FetchLike } from './elasticsearch-index-admin';
import { OutboundHttpError } from '../_http/outbound-http-error';

export { esErrorType, isSuccess } from './elasticsearch-client';
export interface EsResponse {
  status: number;
  body: unknown;
}

const MAX_BODY_IN_MESSAGE = 500;

/**
 * 429, 409 (a version conflict that outlived `retry_on_conflict`) and 5xx are transient: the same
 * message may succeed later. Everything else, a mapping rejection (400) or a script error, is the
 * message's or the request's fault and retrying cannot help.
 */
export function indexingErrorFor(operation: string, response: { status: number; body: unknown }): SearchIndexingError {
  const retryable = response.status === 429 || response.status === 409 || response.status >= 500;
  const text = JSON.stringify(response.body) ?? '';
  const shown = text.length > MAX_BODY_IN_MESSAGE ? `${text.slice(0, MAX_BODY_IN_MESSAGE)}...` : text;
  return new SearchIndexingError(`Elasticsearch ${operation} failed with HTTP ${response.status}: ${shown}`, retryable, { status: response.status });
}

/** `ELASTICSEARCH_NODE` over plain HTTP. Every transport failure is a retryable SearchIndexingError. */
export class ElasticsearchHttp {
  private readonly client: ElasticsearchClient;

  constructor(node: string, timeoutMs = 10_000, fetchFn: FetchLike = (url, init) => fetch(url, init)) {
    this.client = new ElasticsearchClient(node, timeoutMs, fetchFn);
  }

  /** `timeoutMs` overrides the constructor default for this one call (a by-query update outlives a by-id one). */
  async request(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<EsResponse> {
    try {
      const { status, body: parsed } = await this.client.request(method, path, body, timeoutMs);
      return { status, body: parsed };
    } catch (error) {
      if (!(error instanceof OutboundHttpError)) throw error;
      const cause: unknown = error.cause ?? error;
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new SearchIndexingError(`Elasticsearch ${method} ${path} did not answer: ${reason}`, true, { cause });
    }
  }
}
