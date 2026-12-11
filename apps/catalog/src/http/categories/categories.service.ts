import { Inject, Injectable } from '@nestjs/common';

import { isUuid } from '@lib/shared';

import { CATALOG_CLOCK, type CatalogClock } from '../../config/catalog.options';
import { CategoryNotFoundError } from '../../domain/errors/catalog-errors';
import { CATALOG_REPOSITORY, type CategoryRecord, type ICatalogRepository } from '../../domain/repositories/catalog.repository.interface';
import { buildCategoryTree, type CategoryNode } from '../../domain/services/category-tree';

export interface CategoryWithChildren extends CategoryRecord {
  /** Direct children only. */
  children: CategoryRecord[];
}

/** How long the built tree is served from memory. Matches the `Cache-Control: max-age` of the category routes. */
export const CATEGORY_CACHE_TTL_MS = 60_000;

/** api-design/catalog.md "List categories" and "Get category". Reads only. */
@Injectable()
export class CategoriesService {
  private tree: { expires: number; value: Promise<CategoryNode[]> } | undefined;

  constructor(
    @Inject(CATALOG_REPOSITORY) private readonly repository: ICatalogRepository,
    @Inject(CATALOG_CLOCK) private readonly clock: CatalogClock,
  ) {}

  /** The taxonomy is small and changes rarely: built once per TTL, concurrent callers share one in-flight read. */
  getCategories(): Promise<CategoryNode[]> {
    const now = this.clock();
    if (this.tree !== undefined && this.tree.expires > now) {
      return this.tree.value;
    }
    const value = this.repository.findAllCategories().then(buildCategoryTree);
    const entry = { expires: now + CATEGORY_CACHE_TTL_MS, value };
    this.tree = entry;
    // A failed read must not be served for the whole TTL.
    value.catch(() => {
      if (this.tree === entry) {
        this.tree = undefined;
      }
    });
    return value;
  }

  async getCategoryById(categoryId: string): Promise<CategoryWithChildren> {
    // A malformed id can match nothing, and Postgres would answer it with a syntax error (a 500).
    if (!isUuid(categoryId)) {
      throw new CategoryNotFoundError(categoryId);
    }
    const [category, children] = await Promise.all([this.repository.findCategory(categoryId), this.repository.findChildCategories(categoryId)]);
    if (category === null) {
      throw new CategoryNotFoundError(categoryId);
    }
    return { ...category, children };
  }
}
