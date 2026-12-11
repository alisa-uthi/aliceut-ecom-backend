import { buildCategoryTree, type CategoryRow } from './category-tree';

const row = (id: string, parentId: string | null, name = id): CategoryRow => ({ id, parentId, name, slug: name.toLowerCase() });

describe('buildCategoryTree', () => {
  it('should nest children under their parent, roots first, keeping input order', () => {
    const tree = buildCategoryTree([row('a', null, 'Books'), row('b', null, 'Electronics'), row('c', 'b', 'Audio'), row('d', 'b', 'Phones'), row('e', 'c', 'Headphones')]);

    expect(tree.map((n) => n.id)).toEqual(['a', 'b']);
    expect(tree[1]?.children.map((n) => n.id)).toEqual(['c', 'd']);
    expect(tree[1]?.children[0]?.children.map((n) => n.id)).toEqual(['e']);
    expect(tree[0]?.children).toEqual([]);
  });

  it('should return an empty tree for no rows', () => {
    expect(buildCategoryTree([])).toEqual([]);
  });

  it('should treat a row whose parent is missing as a root instead of dropping it', () => {
    expect(buildCategoryTree([row('x', 'missing')]).map((n) => n.id)).toEqual(['x']);
  });
});
