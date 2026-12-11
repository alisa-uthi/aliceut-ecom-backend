import { AppError } from '@lib/shared';

/** The product does not exist, is not ACTIVE (REMOVED is the soft delete), or its id is not a UUID: all one 404. */
export class ProductNotFoundError extends AppError {
  readonly code = 'PRODUCT_NOT_FOUND';

  constructor(productId: string) {
    super('Product not found', { productId });
  }
}

/** The category does not exist, or its id is not a UUID. */
export class CategoryNotFoundError extends AppError {
  readonly code = 'CATEGORY_NOT_FOUND';

  constructor(categoryId: string) {
    super('Category not found', { categoryId });
  }
}
