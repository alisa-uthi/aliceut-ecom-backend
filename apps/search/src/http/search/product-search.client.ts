import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { PRODUCTS_INDEX, type IProductSearchClient, type ProductHit, type ProductSearchRequest, type ProductSearchResponse } from '@lib/contracts';
import { ElasticsearchClient, OutboundHttpError, isSuccess } from '@lib/integrations/elasticsearch';
import { ServiceUnavailableError } from '@lib/shared';


export const SEARCH_CLIENT_OPTIONS = Symbol('SearchClientOptions');

export interface SearchClientOptions {
  node: string;
  timeoutMs: number;
}

export type SearchFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export const SEARCH_FETCH = Symbol('SearchFetch');

/** Reads `products` over `ELASTICSEARCH_NODE`. Any failure is a 503: search is down, not the request wrong. */
@Injectable()
export class HttpProductSearchClient implements IProductSearchClient {
  private readonly logger = new Logger(HttpProductSearchClient.name);

  private readonly client: ElasticsearchClient;

  constructor(
    @Inject(SEARCH_CLIENT_OPTIONS) options: SearchClientOptions,
    @Inject(SEARCH_FETCH) fetchFn: SearchFetch,
  ) {
    this.client = new ElasticsearchClient(options.node, options.timeoutMs, (url, init) =>
      fetchFn(url, { method: init.method, headers: init.headers ?? {}, body: init.body ?? '', signal: init.signal }),
    );
  }

  async search(request: ProductSearchRequest): Promise<ProductSearchResponse> {
    let status: number;
    let text: string;
    try {
      ({ status, text } = await this.client.request('POST', `/${PRODUCTS_INDEX}/_search`, request));
    } catch (error) {
      const cause: unknown = error instanceof OutboundHttpError ? (error.cause ?? error) : error;
      this.logger.warn({ message: 'product search request failed', context: { reason: cause instanceof Error ? cause.name : 'unknown' } });
      throw new ServiceUnavailableError('Search is temporarily unavailable');
    }
    if (!isSuccess({ status })) {
      this.logger.warn({ message: 'product search rejected by Elasticsearch', context: { status } });
      throw new ServiceUnavailableError('Search is temporarily unavailable');
    }
    try {
      const body = JSON.parse(text) as { hits?: { hits?: ProductHit[] }; aggregations?: Record<string, unknown> };
      return { hits: body.hits?.hits ?? [], aggregations: body.aggregations ?? {} };
    } catch (error) {
      // A malformed 2xx (a proxy's HTML page, a truncated body) is the same outage as an unreachable node: a generic 503, never a 500.
      this.logger.warn({ message: 'product search answered with an unreadable body', context: { reason: error instanceof Error ? error.name : 'unknown' } });
      throw new ServiceUnavailableError('Search is temporarily unavailable');
    }
  }
}

/** Reads the node and timeout from config; kept here so the module file only wires. */
export function searchClientOptions(config: ConfigService): SearchClientOptions {
  return { node: config.getOrThrow<string>('ELASTICSEARCH_NODE'), timeoutMs: config.get<number>('SEARCH_TIMEOUT_MS') ?? 3000 };
}
