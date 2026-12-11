/** What catalog may ask the inventory domain for. The inventory app provides it; catalog injects it by token. */
export interface StockReader {
  /**
   * `on_hand_qty - reserved_qty` per offer that has a stock row. An offer with no row is absent:
   * the caller treats that as 0 and never drops the offer (api-design/catalog.md "Field semantics").
   */
  getAvailableQuantities(offerIds: readonly string[]): Promise<Map<string, number>>;
}

export const INVENTORY_STOCK_READER = Symbol('INVENTORY_STOCK_READER');
