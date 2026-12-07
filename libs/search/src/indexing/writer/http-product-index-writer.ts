import { ElasticsearchHttp, esErrorType, indexingErrorFor, isSuccess, type EsResponse } from './elasticsearch-http';
import {
  APPLY_FX_SCRIPT,
  MERGE_OFFER_SCRIPT,
  REMOVE_OFFER_SCRIPT,
  RENAME_SELLER_SCRIPT,
  SET_AVAILABILITY_SCRIPT,
  SET_OFFER_STATUS_SCRIPT,
  SET_SELLER_ACTIVE_SCRIPT,
  type PainlessScript,
} from './painless';
import type { FxRate, OfferEntry, ProductDocument, ProductIndexWriter } from './product-index-writer';
import { SearchIndexingError } from './search-indexing.error';
import type { FetchLike } from '../../products-index/elasticsearch-index-admin';
import { PRODUCTS_INDEX } from '../../products-index/products-index.mapping';

const RETRY_ON_CONFLICT = 3;
const BY_QUERY_TERMS_CHUNK = 5000;
const DEFAULT_BY_QUERY_TIMEOUT_MS = 60_000;

export interface HttpProductIndexWriterOptions {
  /**
   * Timeout of the `_update_by_query` request only. A client timeout shorter than the server-side run
   * abandons a still-running by-query, and the retry would launch an overlapping pass.
   */
  byQueryTimeoutMs?: number;
}

export class HttpProductIndexWriter implements ProductIndexWriter {
  private readonly http: ElasticsearchHttp;

  private readonly byQueryTimeoutMs: number;

  constructor(node: string, timeoutMs?: number, fetchFn?: FetchLike, options: HttpProductIndexWriterOptions = {}) {
    this.http = new ElasticsearchHttp(node, timeoutMs, fetchFn);
    this.byQueryTimeoutMs = options.byQueryTimeoutMs ?? DEFAULT_BY_QUERY_TIMEOUT_MS;
  }

  async upsertProduct(doc: ProductDocument): Promise<void> {
    await this.updateById(doc.product_id, { doc, doc_as_upsert: true }, false);
  }

  async deleteProduct(productId: string): Promise<void> {
    const response = await this.http.request('DELETE', `/${PRODUCTS_INDEX}/_doc/${encodeURIComponent(productId)}`);
    // removing a document that does not exist is not an error (US-P-11); a 404 that carries an
    // error object (e.g. index_not_found_exception) is a missing index, not a missing document
    if (isSuccess(response) || (response.status === 404 && esErrorType(response.body) === undefined)) {
      return;
    }
    throw indexingErrorFor('DELETE document', response);
  }

  async mergeOffer(productId: string, entry: OfferEntry, occurredAt: string): Promise<void> {
    await this.updateById(
      productId,
      {
        scripted_upsert: true,
        upsert: {},
        script: { ...MERGE_OFFER_SCRIPT, params: { product_id: productId, entry, occurred_at: occurredAt } },
      },
      false,
    );
  }

  async setOfferStatus(productId: string, offerId: string, status: string, occurredAt: string): Promise<void> {
    await this.updateById(
      productId,
      { script: { ...SET_OFFER_STATUS_SCRIPT, params: { offer_id: offerId, status, occurred_at: occurredAt } } },
      true,
    );
  }

  async removeOffer(productId: string, offerId: string): Promise<void> {
    await this.updateById(productId, { script: { ...REMOVE_OFFER_SCRIPT, params: { offer_id: offerId } } }, true);
  }

  async setAvailability(productId: string, offerId: string, availableQty: number, occurredAt: string): Promise<void> {
    await this.updateById(
      productId,
      {
        scripted_upsert: true,
        upsert: {},
        script: { ...SET_AVAILABILITY_SCRIPT, params: { product_id: productId, offer_id: offerId, available_qty: availableQty, occurred_at: occurredAt } },
      },
      false,
    );
  }

  async setSellerActive(offerIds: readonly string[], active: boolean, occurredAt: string): Promise<void> {
    // index.max_terms_count is 65536 and a longer terms list is an HTTP 400, so a large seller event goes in chunks
    for (let from = 0; from < offerIds.length; from += BY_QUERY_TERMS_CHUNK) {
      const chunk = offerIds.slice(from, from + BY_QUERY_TERMS_CHUNK);
      // a map, built once per request: the script then tests membership instead of building a set per document
      const offerSet = Object.fromEntries(chunk.map((id) => [id, true] as const));
      await this.updateByQuery(
        { nested: { path: 'offers', query: { terms: { 'offers.offer_id': chunk } } } },
        SET_SELLER_ACTIVE_SCRIPT,
        { offer_set: offerSet, active, occurred_at: occurredAt },
        from === 0,
      );
    }
  }

  async renameSeller(sellerProfileId: string, sellerName: string): Promise<void> {
    await this.updateByQuery(
      { nested: { path: 'offers', query: { term: { 'offers.seller_profile_id': sellerProfileId } } } },
      RENAME_SELLER_SCRIPT,
      { seller_profile_id: sellerProfileId, seller_name: sellerName },
    );
  }

  async applyFxRates(baseCurrency: string, rates: readonly FxRate[]): Promise<void> {
    await this.updateByQuery(
      { nested: { path: 'offers', query: { term: { 'offers.native_currency_code': baseCurrency } } } },
      APPLY_FX_SCRIPT,
      { base: baseCurrency, rates },
    );
  }

  private async updateById(productId: string, body: unknown, missingDocumentIsNoop: boolean): Promise<void> {
    const response = await this.http.request(
      'POST',
      `/${PRODUCTS_INDEX}/_update/${encodeURIComponent(productId)}?retry_on_conflict=${RETRY_ON_CONFLICT}`,
      body,
    );
    if (isSuccess(response)) {
      return;
    }
    if (missingDocumentIsNoop && response.status === 404 && esErrorType(response.body) === 'document_missing_exception') {
      return; // a removal never creates a document and never retries (search.md, removal consumers)
    }
    throw indexingErrorFor('POST update', response);
  }

  /**
   * A by-query update searches the index, and a search cannot see documents that are not refreshed
   * yet, so a seller event arriving within the refresh interval of the offer write would miss it.
   * Refreshing first closes that window; these events are rare enough for the cost not to matter.
   * The scripts are idempotent absolute writes, so `conflicts=proceed` plus a retry converges.
   */
  private async updateByQuery(
    query: unknown,
    script: PainlessScript,
    params: Record<string, unknown>,
    refresh = true,
  ): Promise<void> {
    if (refresh) {
      const refreshed = await this.http.request('POST', `/${PRODUCTS_INDEX}/_refresh`);
      if (!isSuccess(refreshed)) {
        throw indexingErrorFor('POST _refresh', refreshed);
      }
    }
    const response: EsResponse = await this.http.request(
      'POST',
      `/${PRODUCTS_INDEX}/_update_by_query?conflicts=proceed`,
      { query, script: { ...script, params } },
      this.byQueryTimeoutMs,
    );
    if (!isSuccess(response)) {
      throw indexingErrorFor('POST _update_by_query', response);
    }
    const body = response.body as { version_conflicts?: number; failures?: Array<{ status?: unknown }> } | undefined;
    const failures = body?.failures ?? [];
    if (failures.length > 0) {
      const permanent = failures.some((f) => typeof f.status === 'number' && f.status >= 400 && f.status < 500 && ![408, 409, 429].includes(f.status));
      throw new SearchIndexingError(
        `Elasticsearch _update_by_query reported ${failures.length} failed document(s)`,
        !permanent,
      );
    }
    if ((body?.version_conflicts ?? 0) > 0) {
      throw new SearchIndexingError(`Elasticsearch _update_by_query hit ${body?.version_conflicts} version conflict(s)`, true);
    }
  }
}
