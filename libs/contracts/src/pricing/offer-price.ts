/**
 * The live price of one offer after resolution (api-design/catalog.md "Offer currency and price resolution"):
 * a SALE whose window covers now, otherwise the LIST row. Amounts are the stored NUMERIC decimal strings,
 * unrounded; the reader renders them with `Money.toWire(scale)` using the scales of `DisplayRate`.
 * The currency is never here: it is always the offer's `native_currency_code`.
 */
export interface OfferPrice {
  offerId: string;
  priceType: 'LIST' | 'SALE';
  amount: string;
  /** The live LIST amount when priceType is SALE, for a struck-through price; otherwise null. */
  compareAtAmount: string | null;
  saleEndsAt: Date | null;
}

/** What catalog may ask pricing for. The pricing app provides it; catalog injects it by token. */
export interface OfferPriceReader {
  /**
   * One resolved price per offer that has one. An offer with no live LIST row has no price and is simply
   * absent from the result, so the caller decides what to do with it. Reads live price rows only.
   */
  getOfferPrices(offerIds: readonly string[]): Promise<Map<string, OfferPrice>>;
  /**
   * Minor-unit scale per currency code, for rendering an amount in the offer's own currency. Unlike
   * `DisplayRateReader` it does NOT require the currency to be seller-priceable, so a de-listed currency
   * still renders its existing offers. A code with no currency row is absent from the result.
   */
  getCurrencyScales(codes: readonly string[]): Promise<Map<string, number>>;
}

export const PRICING_OFFER_PRICE_READER = Symbol('PRICING_OFFER_PRICE_READER');
