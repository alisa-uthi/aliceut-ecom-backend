import { Inject, Injectable } from '@nestjs/common';

import {
  CATALOG_OFFER_SUMMARY_READER,
  IDENTITY_BUYER_PREFERENCE_READER,
  INVENTORY_STOCK_READER,
  PRICING_DISPLAY_RATE_READER,
  PRICING_OFFER_PRICE_READER,
  SELLER_DIRECTORY,
  type BuyerPreferenceReader,
  type DisplayRateReader,
  type OfferPrice,
  type OfferPriceReader,
  type OfferSummary,
  type OfferSummaryReader,
  type SellerDirectory,
  type StockReader,
} from '@lib/contracts';
import { isUuid } from '@lib/shared';

import { decideAdd, planMerge, type GuestItem, type LiveOffer, type MergeReport } from '../../domain/cart-rules';
import { buildCartView, type CartView } from '../../domain/cart-view';
import { resolveDisplayCurrency } from '../../domain/display-currency';
import { CartItemNotFoundError, CartLimitReachedError, InsufficientStockError, OfferNotFoundError } from '../../domain/errors/cart-errors';
import { CART_REPOSITORY, type ICartRepository } from '../../domain/repositories/cart.repository.interface';

export interface MergeResult {
  cart: CartView;
  mergeReport: MergeReport;
}

/** Everything the ports say about a set of offers, read once per request. */
interface LiveFacts {
  offers: Map<string, OfferSummary>;
  prices: Map<string, OfferPrice>;
  stock: Map<string, number>;
  /** Eligible seller id to business name. */
  sellers: Map<string, string>;
}

/**
 * api-design/cart.md. Writes the `cart` schema only; offers, prices, FX rates, stock, sellers and the buyer's currency
 * preference arrive through the libs/contracts ports. Every mutation of one buyer's cart runs under that buyer's lock
 * (see ICartRepository.withUserLock): port reads happen BEFORE it so no pool connection is held while another is awaited,
 * and the quantity arithmetic happens INSIDE it against the quantities read under the lock.
 * The user id is always the token `sub` the controller passes in, never request input.
 */
@Injectable()
export class CartService {
  constructor(
    @Inject(CART_REPOSITORY) private readonly repository: ICartRepository,
    @Inject(CATALOG_OFFER_SUMMARY_READER) private readonly offers: OfferSummaryReader,
    @Inject(PRICING_OFFER_PRICE_READER) private readonly prices: OfferPriceReader,
    @Inject(PRICING_DISPLAY_RATE_READER) private readonly rates: DisplayRateReader,
    @Inject(SELLER_DIRECTORY) private readonly sellers: SellerDirectory,
    @Inject(INVENTORY_STOCK_READER) private readonly stock: StockReader,
    @Inject(IDENTITY_BUYER_PREFERENCE_READER) private readonly preferences: BuyerPreferenceReader,
  ) {}

  /** "Get cart". The cart row is created on first read (the spec's lazy create). */
  getCart(userId: string, acceptLanguage: string | undefined): Promise<CartView> {
    return this.view(userId, acceptLanguage);
  }

  /** "Add item": the request ADDS to the stored quantity. 404, then 422 stock, then 422 limit, as the spec orders them. */
  async addItem(userId: string, offerId: string, quantity: number, acceptLanguage: string | undefined): Promise<CartView> {
    const facts = await this.readFacts([offerId]);
    if (!this.purchasable(facts, offerId)) {
      throw new OfferNotFoundError(offerId);
    }
    const available = facts.stock.get(offerId) ?? 0;
    await this.repository.withUserLock(userId, async (tx) => {
      const items = await tx.items();
      const existing = items.find((i) => i.offerId === offerId)?.quantity;
      const decision = decideAdd(existing, items.length, quantity, available);
      if (decision.kind === 'EXCEEDS_STOCK') {
        throw new InsufficientStockError(decision.available);
      }
      if (decision.kind === 'LIMIT') {
        throw new CartLimitReachedError();
      }
      await tx.addQuantity(offerId, quantity);
    });
    return this.view(userId, acceptLanguage);
  }

  /** "Update item quantity": an absolute value. Another buyer's item is a 404, never a 403. */
  async updateItemQuantity(userId: string, itemId: string, quantity: number, acceptLanguage: string | undefined): Promise<CartView> {
    const item = isUuid(itemId) ? await this.repository.findItem(userId, itemId) : null;
    if (item === null) {
      throw new CartItemNotFoundError(itemId);
    }
    const available = (await this.stock.getAvailableQuantities([item.offerId])).get(item.offerId) ?? 0;
    await this.repository.withUserLock(userId, async (tx) => {
      // Re-read under the lock: the quantity compared with stock is the one that is stored now, not the one read before the lock.
      const current = (await tx.items()).find((i) => i.id === itemId);
      if (current === undefined) {
        // Deleted between the read and the lock.
        throw new CartItemNotFoundError(itemId);
      }
      // A buyer may always LOWER or keep a quantity, even when stock has since fallen below it (including to 0): only a RAISE
      // beyond live stock is refused.
      if (quantity > available && quantity > current.quantity) {
        throw new InsufficientStockError(available);
      }
      await tx.setQuantityById(itemId, quantity);
    });
    return this.view(userId, acceptLanguage);
  }

  /** "Remove item". 404 when absent or not this buyer's, as the spec says (so a repeated delete is a 404). */
  async removeItem(userId: string, itemId: string): Promise<void> {
    const removed = isUuid(itemId) ? await this.repository.withUserLock(userId, (tx) => tx.deleteItem(itemId)) : false;
    if (!removed) {
      throw new CartItemNotFoundError(itemId);
    }
  }

  /** "Clear cart": idempotent, a buyer with no cart is a no-op. */
  async clearCart(userId: string): Promise<void> {
    await this.repository.withUserLock(userId, (tx) => tx.deleteAll());
  }

  /** "Merge guest cart": see `planMerge`. Live status, stock and the 50-offer limit are checked at merge time. */
  async mergeGuestCart(userId: string, guestItems: readonly GuestItem[], acceptLanguage: string | undefined): Promise<MergeResult> {
    const facts = await this.readFacts([...new Set(guestItems.map((g) => g.offerId))]);
    const live = new Map<string, LiveOffer>();
    for (const [offerId, offer] of facts.offers) {
      live.set(offerId, { purchasable: this.purchasable(facts, offerId), availableQty: facts.stock.get(offerId) ?? 0, productTitle: offer.productTitle });
    }
    const report = await this.repository.withUserLock(userId, async (tx) => {
      const existing = new Map((await tx.items()).map((i) => [i.offerId, i.quantity]));
      const plan = planMerge(existing, guestItems, live);
      if (plan.writes.length > 0) {
        await tx.setQuantities(plan.writes);
      }
      return plan.report;
    });
    return { cart: await this.view(userId, acceptLanguage), mergeReport: report };
  }

  /** ACTIVE offer, an eligible seller and a live price: the three things checkout needs to sell it. */
  private purchasable(facts: LiveFacts, offerId: string): boolean {
    const offer = facts.offers.get(offerId);
    return offer !== undefined && offer.status === 'ACTIVE' && facts.sellers.has(offer.sellerProfileId) && facts.prices.has(offerId);
  }

  private async readFacts(offerIds: readonly string[]): Promise<LiveFacts> {
    if (offerIds.length === 0) {
      return { offers: new Map(), prices: new Map(), stock: new Map(), sellers: new Map() };
    }
    const offers = await this.offers.findOffers(offerIds);
    const sellerIds = [...new Set([...offers.values()].map((o) => o.sellerProfileId))];
    const [prices, stock, eligible] = await Promise.all([this.prices.getOfferPrices(offerIds), this.stock.getAvailableQuantities(offerIds), this.sellers.findEligibleSellers(sellerIds)]);
    return { offers, prices, stock, sellers: new Map(eligible.map((s) => [s.sellerId, s.businessName])) };
  }

  private async displayCurrencyOf(userId: string, acceptLanguage: string | undefined): Promise<string> {
    return resolveDisplayCurrency(await this.preferences.getPreferredCurrency(userId), acceptLanguage);
  }

  /**
   * The cart as GET /cart renders it: live price resolution, never a stored price. Shared by every endpoint that returns a cart.
   * Mutations re-run it after the write on purpose: the response is the one source of truth for totals (accepted cost: one extra read).
   */
  private async view(userId: string, acceptLanguage: string | undefined): Promise<CartView> {
    const [cart, displayCurrency] = await Promise.all([this.repository.getOrCreateCart(userId), this.displayCurrencyOf(userId, acceptLanguage)]);
    const lines = await this.repository.findItems(cart.id);
    const facts = await this.readFacts([...new Set(lines.map((l) => l.offerId))]);

    // ONE call for every native currency: one currency read and one FX read in pricing. With no lines the natives are empty and
    // the call is just the display currency's scale (and its supported check), a cached single-row read: there is no static
    // scale table here, because the scale is pricing's data (JPY 0, others 2) and an empty cart is the cheapest page anyway.
    const { rates, displayScale } = await this.rates.getDisplayRates([...new Set([...facts.offers.values()].map((o) => o.nativeCurrencyCode))], displayCurrency);

    return buildCartView({
      cartId: cart.id,
      updatedAt: cart.updatedAt,
      displayCurrency,
      displayScale,
      lines,
      offers: facts.offers,
      prices: new Map([...facts.prices].map(([id, p]) => [id, { priceType: p.priceType, amount: p.amount }])),
      rates,
      sellerNames: facts.sellers,
      availableQty: facts.stock,
    });
  }
}
