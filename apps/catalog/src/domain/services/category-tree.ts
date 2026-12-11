export interface CategoryRow {
  id: string;
  parentId: string | null;
  name: string;
  slug: string;
}

export interface CategoryNode extends CategoryRow {
  children: CategoryNode[];
}

/**
 * Nests a flat list (api-design/catalog.md "List categories"): roots first, each node's children in the
 * order the rows arrive (the query orders by parent then name). A row whose parent is not in the list is
 * treated as a root rather than dropped, so a partial read never hides a branch.
 */
export function buildCategoryTree(rows: readonly CategoryRow[]): CategoryNode[] {
  const nodes = new Map<string, CategoryNode>(rows.map((row) => [row.id, { ...row, children: [] }]));
  const roots: CategoryNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId === null ? undefined : nodes.get(node.parentId);
    (parent === undefined ? roots : parent.children).push(node);
  }
  return roots;
}
