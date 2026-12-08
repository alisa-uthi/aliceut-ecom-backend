import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { ServiceUnavailableError } from '@lib/shared';

import type { ProductSearchRequest } from './product-search.query';
import { PRODUCTS_INDEX } from '../../index/products-index.mapping';

export interface ProductHit {
  _source: Record<string, unknown>;
  /** `[_score, product_id]`, the tuple `search_after` continues from. */
  sort: unknown[];
}

/** Port: the one read the search service makes. */
export interface IProductSearchClient {
  search(request: ProductSearchRequest): Promise<ProductHit[]>;
}

export const PRODUCT_SEARCH_CLIENT = Symbol('IProductSearchClient');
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

  constructor(
    @Inject(SEARCH_CLIENT_OPTIONS) private readonly options: SearchClientOptions,
    @Inject(SEARCH_FETCH) private readonly fetchFn: SearchFetch,
  ) {}

  async search(request: ProductSearchRequest): Promise<ProductHit[]> {
    let status: number;
    let text: string;
    try {
      const response = await this.fetchFn(`${this.options.node.replace(/\/+$/, '')}/${PRODUCTS_INDEX}/_search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      this.logger.warn({ message: 'product search request failed', context: { reason: error instanceof Error ? error.name : 'unknown' } });
      throw new ServiceUnavailableError('Search is temporarily unavailable');
    }
    if (status < 200 || status >= 300) {
      this.logger.warn({ message: 'product search rejected by Elasticsearch', context: { status } });
      throw new ServiceUnavailableError('Search is temporarily unavailable');
    }
    try {
      const body = JSON.parse(text) as { hits?: { hits?: ProductHit[] } };
      return body.hits?.hits ?? [];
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
