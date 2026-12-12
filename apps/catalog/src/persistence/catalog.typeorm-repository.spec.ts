import { Logger } from '@nestjs/common';
import type { DataSource } from 'typeorm';

import { CatalogTypeOrmRepository } from './catalog.typeorm-repository';

const ID = '019b0000-0000-7000-8000-000000000001';

function build(rows: unknown[]): { repository: CatalogTypeOrmRepository; query: jest.Mock } {
  const query = jest.fn().mockResolvedValue(rows);
  return { repository: new CatalogTypeOrmRepository({ query } as unknown as DataSource), query };
}

/** The SQL runs against real Postgres in catalog.integration.spec.ts; these pin row mapping and bound parameters. */
describe('CatalogTypeOrmRepository', () => {
  it('should map categories and order roots first', async () => {
    const { repository, query } = build([{ id: ID, parent_id: null, name: 'Books', slug: 'books' }]);

    await expect(repository.findAllCategories()).resolves.toEqual([{ id: ID, parentId: null, name: 'Books', slug: 'books' }]);
    expect(String(query.mock.calls[0]?.[0])).toContain('NULLS FIRST');
  });

  it('should find one category and its children by bound id', async () => {
    const { repository, query } = build([{ id: ID, parent_id: 'p', name: 'n', slug: 's' }]);

    await expect(repository.findCategory(ID)).resolves.toEqual({ id: ID, parentId: 'p', name: 'n', slug: 's' });
    await expect(repository.findChildCategories(ID)).resolves.toHaveLength(1);
    expect(query.mock.calls.map((c: unknown[]) => c[1])).toEqual([[ID], [ID]]);
  });

  it('should return null for a missing category or product', async () => {
    const { repository } = build([]);

    await expect(repository.findCategory(ID)).resolves.toBeNull();
    await expect(repository.findActiveProduct(ID)).resolves.toBeNull();
  });

  it('should only ask for ACTIVE products and map the columns', async () => {
    const { repository, query } = build([{ id: ID, title: 't', brand: null, description: 'd', category_id: 'c', status: 'ACTIVE', attributes: { a: 1 } }]);

    await expect(repository.findActiveProduct(ID)).resolves.toEqual({ id: ID, title: 't', brand: null, description: 'd', categoryId: 'c', status: 'ACTIVE', attributes: { a: 1 } });
    expect(String(query.mock.calls[0]?.[0])).toContain("status = 'ACTIVE'");
    expect(query.mock.calls[0]?.[1]).toEqual([ID]);
  });

  it('should cap variants and offers at 200 rows, ordered by id, and warn when the cap is hit', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const many = Array.from({ length: 201 }, (_, i) => ({ id: `v${String(i)}`, sku: 's', attributes: {} }));
    const { repository, query } = build(many);

    await expect(repository.findVariants(ID)).resolves.toHaveLength(200);
    expect(String(query.mock.calls[0]?.[0])).toContain('ORDER BY id LIMIT 201');
    expect(warn).toHaveBeenCalledTimes(1);

    const offers = build(Array.from({ length: 201 }, (_, i) => ({ id: `o${String(i)}`, seller_profile_id: 's', variant_id: 'v', native_currency_code: 'USD', status: 'ACTIVE' })));
    await expect(offers.repository.findActiveOffers(ID)).resolves.toHaveLength(200);
    expect(String(offers.query.mock.calls[0]?.[0])).toContain('ORDER BY id LIMIT 201');
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });

  it('should map variants, images (ordered by position) and ACTIVE offers', async () => {
    const variants = build([{ id: 'v', sku: 'S', attributes: { variantLabel: 'x' } }]);
    await expect(variants.repository.findVariants(ID)).resolves.toEqual([{ id: 'v', sku: 'S', attributes: { variantLabel: 'x' } }]);

    const images = build([{ storage_key: 'k', alt_text: null, position: 0 }]);
    await expect(images.repository.findImages(ID)).resolves.toEqual([{ storageKey: 'k', altText: null, position: 0 }]);
    expect(String(images.query.mock.calls[0]?.[0])).toContain('ORDER BY position');

    const offers = build([{ id: 'o', seller_profile_id: 's', variant_id: 'v', native_currency_code: 'USD', status: 'ACTIVE' }]);
    await expect(offers.repository.findActiveOffers(ID)).resolves.toEqual([{ id: 'o', sellerProfileId: 's', variantId: 'v', nativeCurrencyCode: 'USD', status: 'ACTIVE' }]);
    expect(String(offers.query.mock.calls[0]?.[0])).toContain("status = 'ACTIVE'");
  });

  it('should read offer summaries by bound id array, in any status, and not query for no ids', async () => {
    const { repository, query } = build([
      { id: ID, seller_profile_id: 's', native_currency_code: 'USD', status: 'INACTIVE', title: 't', product_status: 'ACTIVE', attributes: { variantLabel: 'x' } },
    ]);

    await expect(repository.findOfferSummaries([ID])).resolves.toEqual([
      { id: ID, sellerProfileId: 's', nativeCurrencyCode: 'USD', status: 'INACTIVE', productTitle: 't', productStatus: 'ACTIVE', variantAttributes: { variantLabel: 'x' } },
    ]);
    expect(query.mock.calls[0]?.[1]).toEqual([[ID]]);
    expect(String(query.mock.calls[0]?.[0])).not.toContain("status = 'ACTIVE'");
    await expect(repository.findOfferSummaries([])).resolves.toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
