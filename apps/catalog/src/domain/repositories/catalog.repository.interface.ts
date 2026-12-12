export interface CategoryRecord {
  id: string;
  parentId: string | null;
  name: string;
  slug: string;
}

export interface ProductRecord {
  id: string;
  title: string;
  brand: string | null;
  description: string | null;
  categoryId: string;
  status: string;
  attributes: Record<string, unknown> | null;
}

export interface VariantRecord {
  id: string;
  sku: string;
  attributes: Record<string, unknown>;
}

export interface ImageRecord {
  storageKey: string;
  altText: string | null;
  position: number;
}

/** The slice of `catalog.offer` the read endpoints need. `sellerProfileId` is a plain id: the seller schema is not joined. */
export interface OfferRecord {
  id: string;
  sellerProfileId: string;
  variantId: string;
  nativeCurrencyCode: string;
  status: string;
}

/** One offer with the product title and variant attributes of its own product, in any offer status (cart lines). */
export interface OfferSummaryRecord {
  id: string;
  sellerProfileId: string;
  nativeCurrencyCode: string;
  status: string;
  productTitle: string;
  productStatus: string;
  variantAttributes: Record<string, unknown> | null;
}

/** Reads of the catalog schema only. No other module's table is touched here; prices, sellers and stock come through libs/contracts. */
export interface ICatalogRepository {
  /** Every category, ordered by parent (roots first) then name. */
  findAllCategories(): Promise<CategoryRecord[]>;
  findCategory(categoryId: string): Promise<CategoryRecord | null>;
  findChildCategories(categoryId: string): Promise<CategoryRecord[]>;
  /** Null unless the product exists AND is ACTIVE: REMOVED is the soft delete and is never served. */
  findActiveProduct(productId: string): Promise<ProductRecord | null>;
  /** Ordered by id (UUIDv7: creation order). */
  findVariants(productId: string): Promise<VariantRecord[]>;
  /** Ordered by position. */
  findImages(productId: string): Promise<ImageRecord[]>;
  /** ACTIVE offers only, ordered by id. */
  findActiveOffers(productId: string): Promise<OfferRecord[]>;
  /** The offers that exist among `offerIds`, whatever their status. An unknown id is simply absent. */
  findOfferSummaries(offerIds: readonly string[]): Promise<OfferSummaryRecord[]>;
}

export const CATALOG_REPOSITORY = Symbol('ICatalogRepository');
