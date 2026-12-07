import { buildProductSearchRequest } from './product-search.query';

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
});
