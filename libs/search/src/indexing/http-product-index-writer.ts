import type { FetchLike } from '../elasticsearch-index-admin';
import { PRODUCTS_INDEX } from '../products-index.mapping';
import { ElasticsearchHttp, esErrorType, indexingErrorFor, isSuccess, type EsResponse } from './elasticsearch-http';
import {
  APPLY_FX_SCRIPT,
  MERGE_OFFER_SCRIPT,
  REMOVE_OFFER_SCRIPT,
  RENAME_SELLER_SCRIPT,
  SET_AVAILABILITY_SCRIPT,
  SET_SELLER_ACTIVE_SCRIPT,
  type PainlessScript,
} from './painless';
import type { FxRate, OfferEntry, ProductDocument, ProductIndexWriter } from './product-index-writer';
import { SearchIndexingError } from './search-indexing.error';

const RETRY_ON_CONFLICT = 3;

export class HttpProductIndexWriter implements ProductIndexWriter {
  private readonly http: ElasticsearchHttp;

  constructor(node: string, timeoutMs?: number, fetchFn?: FetchLike) {
    this.http = new ElasticsearchHttp(node, timeoutMs, fetchFn);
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

  async mergeOffer(productId: string, entry: OfferEntry): Promise<void> {
    await this.updateById(
      productId,
      { scripted_upsert: true, upsert: {}, script: { ...MERGE_OFFER_SCRIPT, params: { product_id: productId, entry } } },
      false,
    );
  }

  async removeOffer(productId: string, offerId: string): Promise<void> {
    await this.updateById(productId, { script: { ...REMOVE_OFFER_SCRIPT, params: { offer_id: offerId } } }, true);
  }

  async setAvailability(productId: string, offerId: string, availableQty: number): Promise<void> {
    await this.updateById(
      productId,
      {
        scripted_upsert: true,
        upsert: {},
        script: { ...SET_AVAILABILITY_SCRIPT, params: { product_id: productId, offer_id: offerId, available_qty: availableQty } },
      },
      false,
    );
  }

  async setSellerActive(offerIds: readonly string[], active: boolean): Promise<void> {
    if (offerIds.length === 0) {
      return;
    }
    await this.updateByQuery(
      { nested: { path: 'offers', query: { terms: { 'offers.offer_id': offerIds } } } },
      SET_SELLER_ACTIVE_SCRIPT,
      { offer_ids: offerIds, active },
    );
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
   */
  private async updateByQuery(query: unknown, script: PainlessScript, params: Record<string, unknown>): Promise<void> {
    const refreshed = await this.http.request('POST', `/${PRODUCTS_INDEX}/_refresh`);
    if (!isSuccess(refreshed)) {
      throw indexingErrorFor('POST _refresh', refreshed);
    }
    const response: EsResponse = await this.http.request('POST', `/${PRODUCTS_INDEX}/_update_by_query`, {
      query,
      script: { ...script, params },
    });
    if (!isSuccess(response)) {
      throw indexingErrorFor('POST _update_by_query', response);
    }
    const failures = (response.body as { failures?: unknown[] } | undefined)?.failures ?? [];
    if (failures.length > 0) {
      throw new SearchIndexingError(`Elasticsearch _update_by_query reported ${failures.length} failed document(s)`, true);
    }
  }
}
