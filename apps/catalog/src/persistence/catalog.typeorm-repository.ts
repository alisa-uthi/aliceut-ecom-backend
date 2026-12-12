import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type {
  CategoryRecord,
  ICatalogRepository,
  ImageRecord,
  OfferRecord,
  OfferSummaryRecord,
  ProductRecord,
  VariantRecord,
} from '../domain/repositories/catalog.repository.interface';

interface CategoryRow {
  id: string;
  parent_id: string | null;
  name: string;
  slug: string;
}

/** Rows read for one product's variants or offers; beyond it the list is truncated and a warning logged. Documented in api-design/catalog.md. */
export const MAX_ROWS_PER_PRODUCT = 200;

const toCategory = (r: CategoryRow): CategoryRecord => ({ id: r.id, parentId: r.parent_id, name: r.name, slug: r.slug });

/**
 * Explicit SQL on the catalog schema only (CLAUDE.md: one schema per domain, no cross-schema joins).
 * No entity is registered: the schema comes from the raw-SQL migrations, and every value is a bound parameter.
 */
@Injectable()
export class CatalogTypeOrmRepository implements ICatalogRepository {
  private readonly logger = new Logger(CatalogTypeOrmRepository.name);

  constructor(private readonly dataSource: DataSource) {}

  private capped<T>(rows: T[], what: string, productId: string): T[] {
    if (rows.length > MAX_ROWS_PER_PRODUCT) {
      this.logger.warn(`${what} of product ${productId} exceed ${String(MAX_ROWS_PER_PRODUCT)}; the list is truncated`);
      return rows.slice(0, MAX_ROWS_PER_PRODUCT);
    }
    return rows;
  }

  async findAllCategories(): Promise<CategoryRecord[]> {
    const rows = await this.dataSource.query<CategoryRow[]>(
      'SELECT id, parent_id, name, slug FROM catalog.category ORDER BY parent_id NULLS FIRST, name, id',
    );
    return rows.map(toCategory);
  }

  async findCategory(categoryId: string): Promise<CategoryRecord | null> {
    const rows = await this.dataSource.query<CategoryRow[]>('SELECT id, parent_id, name, slug FROM catalog.category WHERE id = $1', [categoryId]);
    const row = rows[0];
    return row === undefined ? null : toCategory(row);
  }

  async findChildCategories(categoryId: string): Promise<CategoryRecord[]> {
    const rows = await this.dataSource.query<CategoryRow[]>(
      'SELECT id, parent_id, name, slug FROM catalog.category WHERE parent_id = $1 ORDER BY name, id',
      [categoryId],
    );
    return rows.map(toCategory);
  }

  async findActiveProduct(productId: string): Promise<ProductRecord | null> {
    const rows = await this.dataSource.query<
      Array<{ id: string; title: string; brand: string | null; description: string | null; category_id: string; status: string; attributes: Record<string, unknown> | null }>
    >(
      "SELECT id, title, brand, description, category_id, status, attributes FROM catalog.product WHERE id = $1 AND status = 'ACTIVE'",
      [productId],
    );
    const r = rows[0];
    return r === undefined
      ? null
      : { id: r.id, title: r.title, brand: r.brand, description: r.description, categoryId: r.category_id, status: r.status, attributes: r.attributes };
  }

  async findVariants(productId: string): Promise<VariantRecord[]> {
    const rows = await this.dataSource.query<Array<{ id: string; sku: string; attributes: Record<string, unknown> }>>(
      'SELECT id, sku, attributes FROM catalog.product_variant WHERE product_id = $1 ORDER BY id LIMIT 201',
      [productId],
    );
    return this.capped(rows, 'Variants', productId).map((r) => ({ id: r.id, sku: r.sku, attributes: r.attributes }));
  }

  async findImages(productId: string): Promise<ImageRecord[]> {
    const rows = await this.dataSource.query<Array<{ storage_key: string; alt_text: string | null; position: number }>>(
      'SELECT storage_key, alt_text, position FROM catalog.product_image WHERE product_id = $1 ORDER BY position',
      [productId],
    );
    return rows.map((r) => ({ storageKey: r.storage_key, altText: r.alt_text, position: r.position }));
  }

  async findActiveOffers(productId: string): Promise<OfferRecord[]> {
    const rows = await this.dataSource.query<Array<{ id: string; seller_profile_id: string; variant_id: string; native_currency_code: string; status: string }>>(
      "SELECT id, seller_profile_id, variant_id, native_currency_code, status FROM catalog.offer WHERE product_id = $1 AND status = 'ACTIVE' ORDER BY id LIMIT 201",
      [productId],
    );
    return this.capped(rows, 'Active offers', productId).map((r) => ({ id: r.id, sellerProfileId: r.seller_profile_id, variantId: r.variant_id, nativeCurrencyCode: r.native_currency_code, status: r.status }));
  }

  async findOfferSummaries(offerIds: readonly string[]): Promise<OfferSummaryRecord[]> {
    if (offerIds.length === 0) {
      return [];
    }
    const rows = await this.dataSource.query<
      Array<{ id: string; seller_profile_id: string; native_currency_code: string; status: string; title: string; product_status: string; attributes: Record<string, unknown> | null }>
    >(
      `SELECT o.id, o.seller_profile_id, o.native_currency_code, o.status, p.title, p.status AS product_status, v.attributes
         FROM catalog.offer o
         JOIN catalog.product p ON p.id = o.product_id
         JOIN catalog.product_variant v ON v.id = o.variant_id AND v.product_id = o.product_id
        WHERE o.id = ANY($1::uuid[])`,
      [[...offerIds]],
    );
    return rows.map((r) => ({
      id: r.id,
      sellerProfileId: r.seller_profile_id,
      nativeCurrencyCode: r.native_currency_code,
      status: r.status,
      productTitle: r.title,
      productStatus: r.product_status,
      variantAttributes: r.attributes,
    }));
  }
}
