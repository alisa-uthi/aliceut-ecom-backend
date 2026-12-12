// Boundary library: event envelope types now; OpenAPI JSON and Avro schemas land with their
// owning sprints. Never depends on a domain module.
export { ENVELOPE_FIELDS, isEventEnvelope, validateEnvelope } from './src/events/event-envelope';
export type { EventEnvelope } from './src/events/event-envelope';
// Generated from libs/contracts/avro/*.avsc by tools/avro/generate-types.js: one payload interface per
// topic. `EventEnvelope<EventPayloadsByTopic['offer.changed']>` types a payload against its schema.
export * from './src/events/event-payloads.generated';
// Cross-domain port: pricing implements it, search consumes it. Neither imports the other.
export { PRICING_DISPLAY_RATE_READER } from './src/pricing/display-rate';
export type { DisplayRate, DisplayRateReader, DisplayRates } from './src/pricing/display-rate';
// FX provider port, its error and quote shape: implemented by an adapter in libs/platform, consumed by pricing.
export { FX_RATE_PROVIDER, FxProviderError } from './src/fx/fx-rate-provider';
export type { FxRateProvider, UsdQuote } from './src/fx/fx-rate-provider';
// Search ports: apps/search owns the behavior, libs/platform holds the Elasticsearch HTTP adapters behind them.
export { PRODUCTS_INDEX } from './src/search/products-index';
export type { ProductsIndexDefinition } from './src/search/products-index';
export { PRODUCT_SEARCH_CLIENT } from './src/search/product-search-client';
export type { IProductSearchClient, ProductHit, ProductSearchRequest, ProductSearchResponse } from './src/search/product-search-client';
export type { FxRate, OfferEntry, ProductDocument, ProductIndexWriter } from './src/search/product-index-writer';
export { SearchIndexingError } from './src/search/search-indexing.error';
// Catalog reads prices, sellers and stock owned by other domains through these ports, never their tables.
export { PRICING_OFFER_PRICE_READER } from './src/pricing/offer-price';
export type { OfferPrice, OfferPriceReader } from './src/pricing/offer-price';
export { SELLER_DIRECTORY } from './src/seller/seller-directory';
export type { EligibleSeller, SellerDirectory } from './src/seller/seller-directory';
export { INVENTORY_STOCK_READER } from './src/inventory/stock-reader';
export type { StockReader } from './src/inventory/stock-reader';
// Object storage port and key/TTL policy: libs/integrations/minio implements it. Keys only are stored, never URLs.
export { OBJECT_STORAGE, ObjectStorageError } from './src/storage/object-storage';
export type { BucketPolicy } from './src/storage/object-policy';
export type { ObjectStat, ObjectStorage, ObjectStorageErrorReason, StorageBucket } from './src/storage/object-storage';
export {
  BUCKET_POLICY,
  DEFAULT_LOGO_URL_TTL_SECONDS,
  MAX_PRESIGN_TTL_SECONDS,
  PRESIGN_TTL_SECONDS,
  clampPresignTtl,
  contentTypeForExtension,
  kycDocumentObjectKey,
  logoObjectKey,
  logoUrlTtlFromEnv,
  parseObjectKey,
  productImageObjectKey,
} from './src/storage/object-policy';
// Identity embeds seller KYC and suspension standing in the access token; the seller domain owns the data.
export { SELLER_CLAIMS_READER } from './src/seller/seller-claims';
export type { SellerClaimsReader, SellerClaimsStatus } from './src/seller/seller-claims';
// The cart reads offers, the buyer's display-currency preference, prices, sellers and stock through ports, never their tables.
export { CATALOG_OFFER_SUMMARY_READER } from './src/catalog/offer-reader';
export type { OfferSummary, OfferSummaryReader } from './src/catalog/offer-reader';
export { IDENTITY_BUYER_PREFERENCE_READER } from './src/identity/buyer-preference';
export type { BuyerPreferenceReader } from './src/identity/buyer-preference';
