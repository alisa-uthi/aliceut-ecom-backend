import type {
  EventEnvelope,
  FxRateUpdatedPayload,
  InventoryChangedPayload,
  InventoryReservationExpiredPayload,
  ListingFlaggedPayload,
  ListingSoftDeletedPayload,
  ModerationListingRemovedPayload,
  OfferChangedPayload,
  ProductChangedPayload,
  SellerProfileChangedPayload,
  SellerReinstatedPayload,
  SellerSuspendedPayload,
  SellerSuspensionExpiredPayload,
} from '@lib/contracts';
import { uuidv7 } from '@lib/shared';

export const IDS = {
  product: '0192b3c4-0000-7000-8000-000000000001',
  category: '0192b3c4-0000-7000-8000-000000000002',
  variant: '0192b3c4-0000-7000-8000-000000000003',
  offerA: '0192b3c4-0000-7000-8000-000000000011',
  offerB: '0192b3c4-0000-7000-8000-000000000012',
  sellerA: '0192b3c4-0000-7000-8000-000000000021',
  sellerB: '0192b3c4-0000-7000-8000-000000000022',
  user: '0192b3c4-0000-7000-8000-000000000031',
} as const;

const AT = '2026-12-07T00:00:00.000Z';

export function envelopeOf<P>(eventType: string, payload: P, occurredAt: string = AT): EventEnvelope<P> {
  return { event_id: uuidv7(), event_type: eventType, event_version: 1, occurred_at: occurredAt, correlation_id: uuidv7(), payload };
}

export const productChanged = (over: Partial<ProductChangedPayload> = {}): ProductChangedPayload => ({
  product_id: IDS.product,
  change_type: 'CREATED',
  category_id: IDS.category,
  category_path: ['electronics', 'audio'],
  title: 'Headphones',
  brand: 'Acme',
  description: null,
  status: 'ACTIVE',
  created_at: AT,
  variants: [{ variant_id: IDS.variant, sku: 'SKU-1', attributes: '{"color":"black"}' }],
  images: [{ storage_key: 'products/1.jpg', position: 0 }],
  ...over,
});

export const offerChanged = (over: Partial<OfferChangedPayload> = {}): OfferChangedPayload => ({
  offer_id: IDS.offerA,
  product_id: IDS.product,
  seller_id: IDS.sellerA,
  variant_id: IDS.variant,
  change_type: 'CREATED',
  status: 'ACTIVE',
  seller_name: 'Seller A',
  seller_active: true,
  currency_code: 'USD',
  prices: [{ amount: '20.0000', price_type: 'LIST', starts_at: null, ends_at: null }],
  display_prices: { USD: '20.0000', THB: '730.0000', JPY: '3000.0000', SGD: '27.0000' },
  ...over,
});

export const inventoryChanged = (over: Partial<InventoryChangedPayload> = {}): InventoryChangedPayload => ({
  offer_id: IDS.offerA,
  product_id: IDS.product,
  seller_id: IDS.sellerA,
  on_hand_qty: 10,
  reserved_qty: 0,
  available_qty: 10,
  change_reason: 'MANUAL_UPDATE',
  delta: 10,
  adjustment_reason: null,
  ...over,
});

export const reservationExpired = (over: Partial<InventoryReservationExpiredPayload> = {}): InventoryReservationExpiredPayload => ({
  reservation_id: IDS.user,
  offer_id: IDS.offerA,
  product_id: IDS.product,
  order_id: IDS.user,
  available_qty: 8,
  released_at: AT,
  ...over,
});

export const sellerSuspended = (over: Partial<SellerSuspendedPayload> = {}): SellerSuspendedPayload => ({
  seller_id: IDS.sellerA,
  seller_user_id: IDS.user,
  reason: 'Policy breach',
  admin_user_id: IDS.user,
  suspended_at: AT,
  offer_ids: [IDS.offerA],
  is_permanent: true,
  suspended_until: null,
  duration_label: 'Permanent',
  seller_name: 'Seller A',
  seller_email: 'seller-a@example.com',
  business_name: 'Seller A Ltd',
  ...over,
});

export const sellerReinstated = (over: Partial<SellerReinstatedPayload> = {}): SellerReinstatedPayload => ({
  seller_id: IDS.sellerA,
  seller_user_id: IDS.user,
  seller_email: 'seller-a@example.com',
  seller_name: 'Seller A',
  business_name: 'Seller A Ltd',
  admin_id: IDS.user,
  reinstated_at: AT,
  reason: null,
  offer_ids: [IDS.offerA],
  ...over,
});

export const suspensionExpired = (over: Partial<SellerSuspensionExpiredPayload> = {}): SellerSuspensionExpiredPayload => ({
  seller_id: IDS.sellerA,
  seller_user_id: IDS.user,
  seller_email: 'seller-a@example.com',
  seller_name: 'Seller A',
  business_name: 'Seller A Ltd',
  suspended_until: AT,
  expired_at: AT,
  offer_ids: [IDS.offerA],
  ...over,
});

export const sellerProfileChanged = (over: Partial<SellerProfileChangedPayload> = {}): SellerProfileChangedPayload => ({
  seller_id: IDS.sellerA,
  seller_name: 'Seller A Renamed',
  changed_at: AT,
  ...over,
});

export const listingFlagged = (over: Partial<ListingFlaggedPayload> = {}): ListingFlaggedPayload => ({
  offer_id: IDS.offerA,
  product_id: IDS.product,
  product_title: 'Headphones',
  seller_id: IDS.sellerA,
  seller_user_id: IDS.user,
  seller_email: 'seller-a@example.com',
  seller_name: 'Seller A',
  moderation_case_id: IDS.user,
  source: 'KEYWORD_MATCH',
  flag_reason: 'Blocklist match',
  matched_terms: ['term'],
  admin_user_id: null,
  flagged_at: AT,
  ...over,
});

export const listingRemoved = (over: Partial<ModerationListingRemovedPayload> = {}): ModerationListingRemovedPayload => ({
  offer_id: IDS.offerA,
  product_id: IDS.product,
  seller_id: IDS.sellerA,
  seller_user_id: IDS.user,
  seller_email: 'seller-a@example.com',
  seller_name: 'Seller A',
  product_title: 'Headphones',
  removal_category: 'OTHER',
  removal_reason_text: 'Removed by admin',
  admin_user_id: IDS.user,
  moderation_case_id: IDS.user,
  removed_at: AT,
  ...over,
});

export const listingSoftDeleted = (over: Partial<ListingSoftDeletedPayload> = {}): ListingSoftDeletedPayload => ({
  product_id: IDS.product,
  offer_id: IDS.offerA,
  seller_id: IDS.sellerA,
  deleted_at: AT,
  ...over,
});

export const fxRateUpdated = (over: Partial<FxRateUpdatedPayload> = {}): FxRateUpdatedPayload => ({
  base_currency: 'USD',
  rates: [
    { currency_code: 'THB', rate: '36.50000000', as_of: AT },
    { currency_code: 'JPY', rate: '150.00000000', as_of: AT },
    { currency_code: 'SGD', rate: '1.35000000', as_of: AT },
  ],
  ...over,
});
