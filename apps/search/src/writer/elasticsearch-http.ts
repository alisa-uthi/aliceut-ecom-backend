import { SearchIndexingError } from './search-indexing.error';
import type { FetchLike } from '../index/elasticsearch-index-admin';

export interface EsResponse {
  status: number;
  body: unknown;
}

const MAX_BODY_IN_MESSAGE = 500;

export function isSuccess(response: EsResponse): boolean {
  return response.status >= 200 && response.status < 300;
}

/** `error.type` of an Elasticsearch error body, when the body has that shape. */
export function esErrorType(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) {
    return undefined;
  }
  const error = (body as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const type = (error as { type?: unknown }).type;
  return typeof type === 'string' ? type : undefined;
}

/**
 * 429, 409 (a version conflict that outlived `retry_on_conflict`) and 5xx are transient: the same
 * message may succeed later. Everything else, a mapping rejection (400) or a script error, is the
 * message's or the request's fault and retrying cannot help.
 */
export function indexingErrorFor(operation: string, response: EsResponse): SearchIndexingError {
  const retryable = response.status === 429 || response.status === 409 || response.status >= 500;
  const text = JSON.stringify(response.body) ?? '';
  const shown = text.length > MAX_BODY_IN_MESSAGE ? `${text.slice(0, MAX_BODY_IN_MESSAGE)}...` : text;
  return new SearchIndexingError(`Elasticsearch ${operation} failed with HTTP ${response.status}: ${shown}`, retryable, { status: response.status });
}

function parseJson(text: string): unknown {
  if (text.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** `ELASTICSEARCH_NODE` over plain HTTP. Every transport failure is a retryable SearchIndexingError. */
export class ElasticsearchHttp {
  constructor(
    private readonly node: string,
    private readonly timeoutMs = 10_000,
    private readonly fetchFn: FetchLike = (url, init) => fetch(url, init),
  ) {}

  /** `timeoutMs` overrides the constructor default for this one call (a by-query update outlives a by-id one). */
  async request(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<EsResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs ?? this.timeoutMs);
    try {
      const response = await this.fetchFn(`${this.node.replace(/\/+$/, '')}${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      return { status: response.status, body: parseJson(await response.text()) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SearchIndexingError(`Elasticsearch ${method} ${path} did not answer: ${reason}`, true, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }
}
