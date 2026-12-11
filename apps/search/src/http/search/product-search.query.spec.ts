import { PRODUCT_SORTS, buildProductSearchRequest, type ProductSortBy } from './product-search.query';

type Clause = Record<string, unknown>;

function filtersOf(q: string | undefined): Clause[] {
  const body = buildProductSearchRequest({ q, limit: 20, searchAfter: undefined });
  return (body.query['bool'] as { filter: Clause[] }).filter;
}

describe('buildProductSearchRequest', () => {
  it('should ask for one more hit than the page and never count the total', () => {
    const body = buildProductSearchRequest({ q: 'camera', limit: 20, searchAfter: undefined });

    expect({ size: body.size, track: body.track_total_hits }).toEqual({ size: 21, track: false });
  });

  it('should sort by score then product_id, never _id (ADR-0010)', () => {
    const { sort } = buildProductSearchRequest({ q: 'camera', limit: 5, searchAfter: undefined });

    expect(sort).toEqual([{ _score: { order: 'desc' } }, { product_id: { order: 'asc' } }]);
    expect(JSON.stringify(sort)).not.toContain('"_id"');
  });

  it('should match title, brand and description fuzzily, title weighted highest', () => {
    const { query } = buildProductSearchRequest({ q: 'sonny headphon', limit: 20, searchAfter: undefined });
    const must = (query['bool'] as { must: Array<{ multi_match: { fields: string[]; fuzziness: string } }> }).must;

    expect(must[0]?.multi_match).toMatchObject({ fields: ['title^3', 'brand^2', 'description'], fuzziness: 'AUTO' });
  });

  it.each([undefined, '', '   '])('should list every eligible product when q is %p', (q) => {
    const { query } = buildProductSearchRequest({ q, limit: 20, searchAfter: undefined });

    expect((query['bool'] as { must: unknown[] }).must).toEqual([]);
  });

  it('should require an ACTIVE product with an ACTIVE offer from an active seller', () => {
    const filter = filtersOf('camera');

    expect(filter).toContainEqual({ term: { status: 'ACTIVE' } });
    expect(filter).toContainEqual({
      nested: { path: 'offers', query: { bool: { filter: [{ term: { 'offers.seller_active': true } }, { term: { 'offers.status': 'ACTIVE' } }] } } },
    });
  });

  it('should leave out search_after on the first page and carry it on later ones', () => {
    const first = buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined });
    const next = buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: [1.5, 'p-1'] });

    expect({ first: 'search_after' in first, next: next.search_after }).toEqual({ first: false, next: [1.5, 'p-1'] });
  });

  it('should not ask Elasticsearch for any rating field', () => {
    expect(JSON.stringify(buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined }))).not.toMatch(/rating/);
  });

  describe('filters', () => {
    const base = { q: 'a', limit: 5, searchAfter: undefined };
    const post = (over: Partial<Parameters<typeof buildProductSearchRequest>[0]>) =>
      buildProductSearchRequest({ ...base, ...over }).post_filter as { bool: { filter: unknown[] } } | undefined;

    it('should add no post_filter when no filter is set', () => {
      expect(buildProductSearchRequest(base).post_filter).toBeUndefined();
    });

    it('should term-match the category slug against category_path', () => {
      expect(post({ category: 'electronics' })?.bool.filter).toEqual([{ term: { category_path: 'electronics' } }]);
    });

    it('should range on display_prices of the requested currency with the bounds as strings', () => {
      expect(post({ priceMin: '10', priceMax: '99.99', currency: 'THB' })?.bool.filter).toEqual([{ range: { 'display_prices.THB': { gte: '10', lte: '99.99' } } }]);
    });

    it('should accept one price bound alone and default to USD', () => {
      expect(post({ priceMax: '5' })?.bool.filter).toEqual([{ range: { 'display_prices.USD': { lte: '5' } } }]);
    });

    it('should filter in-stock on the rollup, and add nothing for inStock=false', () => {
      expect(post({ inStock: true })?.bool.filter).toEqual([{ term: { in_stock: true } }]);
      expect(post({ inStock: false })).toBeUndefined();
    });

    it('should combine every filter with AND', () => {
      expect(post({ category: 'c', priceMin: '1', inStock: true })?.bool.filter).toHaveLength(3);
    });

    it('should refuse a currency that is not a plain code, since it names a field', () => {
      expect(() => buildProductSearchRequest({ ...base, priceMin: '1', currency: 'USD.x' })).toThrow(TypeError);
    });
  });

  describe('facets', () => {
    it('should leave each facet out of its own filter but under the others', () => {
      const { aggs } = buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined, category: 'c', priceMin: '1', inStock: true });
      const bool = (name: string) => (aggs?.[name] as { filter: { bool: { filter: unknown[] } } }).filter.bool.filter;

      expect(bool('categories')).toEqual([{ range: { 'display_prices.USD': { gte: '1' } } }, { term: { in_stock: true } }]);
      expect(bool('price_base')).toEqual([{ term: { category_path: 'c' } }, { term: { in_stock: true } }]);
    });

    it('should add a display-currency price aggregation only for a non-USD currency', () => {
      const usd = buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined });
      const thb = buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined, currency: 'THB' });

      expect([Object.keys(usd.aggs ?? {}), Object.keys(thb.aggs ?? {})]).toEqual([['categories', 'price_base'], ['categories', 'price_base', 'price_display']]);
    });
  });

  describe('sorting', () => {
    const sortOf = (sortBy: ProductSortBy, currency?: string) => buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined, sortBy, currency }).sort;
    const tiebreak = { product_id: { order: 'asc' } };

    it.each([
      ['relevance', undefined, [{ _score: { order: 'desc' } }, tiebreak]],
      ['priceAsc', undefined, [{ 'display_prices.USD': { order: 'asc' } }, tiebreak]],
      ['priceDesc', 'SGD', [{ 'display_prices.SGD': { order: 'desc' } }, tiebreak]],
      ['newest', undefined, [{ created_at: { order: 'desc' } }, tiebreak]],
    ] as const)('should sort %s (currency %s) and always tie-break on product_id', (sortBy, currency, expected) => {
      expect(sortOf(sortBy, currency)).toEqual(expected);
    });

    it('should default to relevance and never sort on _id or rating', () => {
      const body = buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined });

      expect(body.sort[0]).toEqual({ _score: { order: 'desc' } });
      expect(JSON.stringify(PRODUCT_SORTS)).not.toMatch(/rating|_id/);
    });

    it('should keep a product without a price in the sort currency out of a price sort, and read the price back as a string', () => {
      const body = buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined, sortBy: 'priceAsc', currency: 'JPY' });

      expect((body.post_filter as { bool: { filter: unknown[] } }).bool.filter).toContainEqual({ exists: { field: 'display_prices.JPY' } });
      expect(body._source).toContain('display_prices.JPY');
    });

    it('should never ask for scores on a field sort', () => {
      expect(JSON.stringify(buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined, sortBy: 'newest' }))).not.toContain('track_scores');
    });

    it('should keep the price-sort exists clause out of every facet, so facets are identical across sortBy', () => {
      const facets = (sortBy: ProductSortBy) => buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined, category: 'c', inStock: true, sortBy }).aggs;

      expect(facets('priceAsc')).toEqual(facets('relevance'));
      expect(JSON.stringify(facets('priceDesc'))).not.toContain('exists');
    });
  });

  describe('cursor pages', () => {
    const next = (over: Partial<Parameters<typeof buildProductSearchRequest>[0]> = {}) =>
      buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: [1, 'p'], category: 'c', priceMax: '9', inStock: true, sortBy: 'priceAsc', ...over });

    it('should carry no aggregations and no post_filter, with the filters inside query.bool.filter', () => {
      const body = next();
      const filter = (body.query['bool'] as { filter: unknown[] }).filter;

      expect(body.aggs).toBeUndefined();
      expect(body.post_filter).toBeUndefined();
      expect(filter).toEqual(expect.arrayContaining([{ term: { category_path: 'c' } }, { range: { 'display_prices.USD': { lte: '9' } } }, { term: { in_stock: true } }, { exists: { field: 'display_prices.USD' } }]));
    });

    it('should match the same products as the first page: same filters, only placed differently', () => {
      const first = buildProductSearchRequest({ q: 'a', limit: 5, searchAfter: undefined, category: 'c', priceMax: '9', inStock: true, sortBy: 'priceAsc' });
      const firstClauses = [...(first.query['bool'] as { filter: unknown[] }).filter, ...(first.post_filter as { bool: { filter: unknown[] } }).bool.filter];
      const laterClauses = (next().query['bool'] as { filter: unknown[] }).filter;

      expect(laterClauses).toHaveLength(firstClauses.length);
      expect(laterClauses).toEqual(expect.arrayContaining(firstClauses));
    });
  });
});
