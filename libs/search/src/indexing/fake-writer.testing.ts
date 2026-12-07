import type { FxRate, OfferEntry, ProductDocument, ProductIndexWriter } from './product-index-writer';

export interface RecordedCall {
  method: keyof ProductIndexWriter;
  args: unknown[];
}

/** Records every call so a handler spec asserts on what was asked of the index, with no Elasticsearch. */
export class RecordingWriter implements ProductIndexWriter {
  readonly calls: RecordedCall[] = [];

  private record(method: keyof ProductIndexWriter, ...args: unknown[]): Promise<void> {
    this.calls.push({ method, args });
    return Promise.resolve();
  }

  upsertProduct(doc: ProductDocument): Promise<void> {
    return this.record('upsertProduct', doc);
  }
  deleteProduct(productId: string): Promise<void> {
    return this.record('deleteProduct', productId);
  }
  mergeOffer(productId: string, entry: OfferEntry): Promise<void> {
    return this.record('mergeOffer', productId, entry);
  }
  removeOffer(productId: string, offerId: string): Promise<void> {
    return this.record('removeOffer', productId, offerId);
  }
  setAvailability(productId: string, offerId: string, availableQty: number): Promise<void> {
    return this.record('setAvailability', productId, offerId, availableQty);
  }
  setSellerActive(offerIds: readonly string[], active: boolean): Promise<void> {
    return this.record('setSellerActive', offerIds, active);
  }
  renameSeller(sellerProfileId: string, sellerName: string): Promise<void> {
    return this.record('renameSeller', sellerProfileId, sellerName);
  }
  applyFxRates(baseCurrency: string, rates: readonly FxRate[]): Promise<void> {
    return this.record('applyFxRates', baseCurrency, rates);
  }
}
