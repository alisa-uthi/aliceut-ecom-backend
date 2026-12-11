/**
 * DEV ONLY seed support. Builds the domain events the seeded rows would have produced, so the local
 * outbox relay and the search consumers index the seeded catalogue (ADR-0036). Payloads are the
 * generated contract types, so a drift from the Avro schemas fails typecheck. Nothing is published
 * here: the loader appends these through OutboxService inside the seed transaction.
 */
import type { FixtureSeller } from './fixture';
import { SEED_CORRELATION_ID } from './ids';
import { displayPrices, type PlannedOffer, type PlannedProduct } from './plan';
import type { InventoryChangedPayload, OfferChangedPayload, ProductChangedPayload, SellerProfileChangedPayload } from '../../../libs/contracts';
import type { DomainEvent } from '../../../libs/platform';

function event(aggregateType: string, aggregateId: string, topic: string, payload: unknown): DomainEvent {
  return { aggregateType, aggregateId, topic, eventType: topic, eventVersion: 1, payload, correlationId: SEED_CORRELATION_ID };
}

export function productChangedEvent(product: PlannedProduct, createdAt: string): DomainEvent {
  const payload: ProductChangedPayload = {
    product_id: product.id,
    change_type: 'CREATED',
    category_id: product.categoryId,
    category_path: [...product.categoryPath],
    title: product.title,
    brand: product.brand,
    description: product.description,
    status: 'ACTIVE',
    created_at: createdAt,
    variants: product.variants.map((variant) => ({ variant_id: variant.id, sku: variant.sku, attributes: JSON.stringify(variant.attributes) })),
    images: product.images.map((image) => ({ storage_key: image.storageKey, position: image.position })),
  };
  return event('product', product.id, 'product.changed', payload);
}

export function offerChangedEvent(offer: PlannedOffer, productId: string, sellerProfileId: string, seller: FixtureSeller): DomainEvent {
  const payload: OfferChangedPayload = {
    offer_id: offer.id,
    product_id: productId,
    seller_id: sellerProfileId,
    variant_id: offer.variantId,
    change_type: 'CREATED',
    status: 'ACTIVE',
    seller_name: seller.business_name,
    seller_active: true,
    currency_code: offer.currency,
    prices: offer.prices.map((price) => ({ amount: price.amount, price_type: price.priceType, starts_at: price.startsAt, ends_at: price.endsAt })),
    display_prices: displayPrices(offer),
  };
  // Partition key is offer_id (kafka-events.md 2.11).
  return event('offer', offer.id, 'offer.changed', payload);
}

export function inventoryChangedEvent(offer: PlannedOffer, productId: string, sellerProfileId: string): DomainEvent {
  const payload: InventoryChangedPayload = {
    offer_id: offer.id,
    product_id: productId,
    seller_id: sellerProfileId,
    on_hand_qty: offer.onHandQty,
    reserved_qty: 0,
    available_qty: offer.onHandQty,
    change_reason: 'MANUAL_UPDATE',
    delta: offer.onHandQty,
    adjustment_reason: null,
  };
  // Partition key is offer_id (kafka-events.md 2.12).
  return event('inventory', offer.id, 'inventory.changed', payload);
}

export function sellerProfileChangedEvent(sellerProfileId: string, seller: FixtureSeller, changedAt: string): DomainEvent {
  const payload: SellerProfileChangedPayload = { seller_id: sellerProfileId, seller_name: seller.business_name, changed_at: changedAt };
  return event('seller', sellerProfileId, 'seller.profile_changed', payload);
}
