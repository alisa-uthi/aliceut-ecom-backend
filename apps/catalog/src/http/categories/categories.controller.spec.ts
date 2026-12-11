import { CategoriesController } from './categories.controller';
import type { CategoriesService } from './categories.service';

describe('CategoriesController', () => {
  it('should wrap the tree in { data }', async () => {
    const tree = [{ id: 'a', parentId: null, name: 'n', slug: 's', children: [] }];
    const controller = new CategoriesController({ getCategories: jest.fn().mockResolvedValue(tree) } as unknown as CategoriesService);

    await expect(controller.listCategories()).resolves.toEqual({ data: tree });
  });

  it('should pass the id through and wrap the category in { data }', async () => {
    const category = { id: 'a', parentId: null, name: 'n', slug: 's', children: [] };
    const getCategoryById = jest.fn().mockResolvedValue(category);
    const controller = new CategoriesController({ getCategoryById } as unknown as CategoriesService);

    await expect(controller.getCategory('a')).resolves.toEqual({ data: category });
    expect(getCategoryById).toHaveBeenCalledWith('a');
  });
});
