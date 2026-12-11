import { CategoriesService } from './categories.service';
import { CategoryNotFoundError } from '../../domain/errors/catalog-errors';
import type { ICatalogRepository } from '../../domain/repositories/catalog.repository.interface';

const ROOT = '019b0000-0000-7000-8000-000000000001';
const CHILD = '019b0000-0000-7000-8000-000000000002';

function build(overrides: Partial<ICatalogRepository> = {}, clock: { now: number } = { now: 0 }): { service: CategoriesService; repo: jest.Mocked<ICatalogRepository> } {
  const repo = {
    findAllCategories: jest.fn().mockResolvedValue([]),
    findCategory: jest.fn().mockResolvedValue(null),
    findChildCategories: jest.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as jest.Mocked<ICatalogRepository>;
  return { service: new CategoriesService(repo, () => clock.now), repo };
}

describe('CategoriesService', () => {
  it('should return the nested tree', async () => {
    const { service } = build({
      findAllCategories: jest.fn().mockResolvedValue([
        { id: ROOT, parentId: null, name: 'Electronics', slug: 'electronics' },
        { id: CHILD, parentId: ROOT, name: 'Audio', slug: 'audio' },
      ]),
    });

    const tree = await service.getCategories();

    expect(tree).toHaveLength(1);
    expect(tree[0]?.children.map((c) => c.id)).toEqual([CHILD]);
  });

  it('should build the tree once per TTL and share one in-flight read', async () => {
    const clock = { now: 0 };
    const { service, repo } = build({}, clock);

    await Promise.all([service.getCategories(), service.getCategories()]);
    clock.now = 59_999;
    await service.getCategories();
    expect(repo.findAllCategories).toHaveBeenCalledTimes(1);

    clock.now = 60_000;
    await service.getCategories();
    expect(repo.findAllCategories).toHaveBeenCalledTimes(2);
  });

  it('should not cache a failed read', async () => {
    const findAllCategories = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue([]);
    const { service } = build({ findAllCategories });

    await expect(service.getCategories()).rejects.toThrow('down');
    await new Promise((r) => setImmediate(r));
    await expect(service.getCategories()).resolves.toEqual([]);
  });

  it('should return one category with its direct children', async () => {
    const { service, repo } = build({
      findCategory: jest.fn().mockResolvedValue({ id: ROOT, parentId: null, name: 'Electronics', slug: 'electronics' }),
      findChildCategories: jest.fn().mockResolvedValue([{ id: CHILD, parentId: ROOT, name: 'Audio', slug: 'audio' }]),
    });

    await expect(service.getCategoryById(ROOT)).resolves.toEqual({
      id: ROOT,
      parentId: null,
      name: 'Electronics',
      slug: 'electronics',
      children: [{ id: CHILD, parentId: ROOT, name: 'Audio', slug: 'audio' }],
    });
    expect(repo.findChildCategories).toHaveBeenCalledWith(ROOT);
  });

  it('should answer CategoryNotFoundError for an unknown category', async () => {
    const { service, repo } = build();

    await expect(service.getCategoryById(ROOT)).rejects.toBeInstanceOf(CategoryNotFoundError);
    expect(repo.findCategory).toHaveBeenCalledTimes(1);
  });

  it('should answer CategoryNotFoundError for a malformed id without querying', async () => {
    const { service, repo } = build();

    await expect(service.getCategoryById('not-a-uuid')).rejects.toBeInstanceOf(CategoryNotFoundError);
    expect(repo.findCategory).not.toHaveBeenCalled();
    expect(repo.findChildCategories).not.toHaveBeenCalled();
  });
});
