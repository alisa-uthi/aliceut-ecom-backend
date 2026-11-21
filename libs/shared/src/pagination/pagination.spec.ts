import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';


import { decodeCursor, encodeCursor } from './cursor';
import { buildCursorPage, DEFAULT_PAGE_LIMIT, fetchSize } from './cursor-page';
import { PaginationQueryDto } from './pagination-query.dto';
import { InvalidCursorError } from '../errors/shared-errors';

describe('cursor', () => {
  const values = { placedAt: '2026-09-02T14:30:00.000Z', id: '01930abc-0000-7000-8000-000000000001' };

  it('should round-trip a sort tuple through base64url', () => {
    const cursor = encodeCursor(values);

    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(cursor).values).toEqual(values);
  });

  it('should round-trip with a matching scope', () => {
    expect(decodeCursor(encodeCursor(values, 'placedAt:desc'), 'placedAt:desc').values).toEqual(values);
  });

  it('should reject a cursor presented under a different sort or filter scope', () => {
    expect(() => decodeCursor(encodeCursor(values, 'placedAt:desc'), 'price:asc')).toThrow(InvalidCursorError);
    expect(() => decodeCursor(encodeCursor(values), 'price:asc')).toThrow(InvalidCursorError);
    expect(() => decodeCursor(encodeCursor(values, 'x'))).toThrow(InvalidCursorError);
  });

  it.each([
    ['empty', ''],
    ['not base64url', 'not a cursor!'],
    ['not json', Buffer.from('hello').toString('base64url')],
    ['json array', Buffer.from('[1]').toString('base64url')],
    ['json scalar', Buffer.from('42').toString('base64url')],
    ['json null', Buffer.from('null').toString('base64url')],
    ['non-string value', Buffer.from('{"id":1}').toString('base64url')],
    ['missing id', Buffer.from('{"placedAt":"x"}').toString('base64url')],
    ['oversize', 'a'.repeat(2000)],
  ])('should throw InvalidCursorError (a 400) for a malformed cursor: %s', (_label, raw) => {
    expect(() => decodeCursor(raw)).toThrow(InvalidCursorError);
  });

  it('should refuse to encode a tuple without an id or with the reserved key', () => {
    expect(() => encodeCursor({ placedAt: 'x' })).toThrow(TypeError);
    expect(() => encodeCursor({ id: '1', _s: 'x' })).toThrow(TypeError);
  });
});

describe('buildCursorPage', () => {
  const rows = [1, 2, 3].map((n) => ({ id: `id-${n}`, n }));
  const cursorOf = (r: { id: string }): Record<string, string> => ({ id: r.id });

  it('should drop the extra row and issue a nextCursor when more exist', () => {
    const page = buildCursorPage(rows, 2, cursorOf);

    expect(page.data).toHaveLength(2);
    expect(page.meta.hasMore).toBe(true);
    expect(decodeCursor(page.meta.nextCursor ?? '').values).toEqual({ id: 'id-2' });
  });

  it('should return a null cursor on the last page and expose no totals', () => {
    const page = buildCursorPage(rows.slice(0, 2), 2, cursorOf);

    expect(page.meta).toEqual({ nextCursor: null, hasMore: false });
    expect(Object.keys(page.meta).sort()).toEqual(['hasMore', 'nextCursor']);
  });

  it('should treat an empty result as a valid page', () => {
    expect(buildCursorPage([], 20, cursorOf)).toEqual({ data: [], meta: { nextCursor: null, hasMore: false } });
  });

  it('should fetch one more row than the page size', () => {
    expect(fetchSize(20)).toBe(21);
  });
});

describe('PaginationQueryDto', () => {
  const check = async (plain: object): Promise<string[]> =>
    (await validate(plainToInstance(PaginationQueryDto, plain))).map((e) => e.property);

  it('should default the limit to 20', () => {
    expect(new PaginationQueryDto().effectiveLimit).toBe(DEFAULT_PAGE_LIMIT);
    expect(plainToInstance(PaginationQueryDto, { limit: '5' }).effectiveLimit).toBe(5);
  });

  it('should accept a query-string limit', async () => {
    expect(await check({ limit: '50' })).toEqual([]);
  });

  it('should reject a limit above 100 rather than clamping it', async () => {
    expect(await check({ limit: '101' })).toEqual(['limit']);
    expect(await check({ limit: '0' })).toEqual(['limit']);
  });
});
