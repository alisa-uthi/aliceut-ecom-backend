import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';


import { decodeCursor, encodeCursor, isCursorDecimal, isCursorIsoDate } from './cursor';
import { buildCursorPage, DEFAULT_PAGE_LIMIT, fetchSize } from './cursor-page';
import { PaginationQueryDto } from './pagination-query.dto';
import { InvalidCursorError } from '../errors/shared-errors';

const ID = '01930abc-0000-7000-8000-000000000001';
const PLACED_AT = '2026-09-02T14:30:00.000Z';
const schema = { placedAt: isCursorIsoDate } as const;
const forge = (obj: Record<string, string>): string => Buffer.from(JSON.stringify(obj)).toString('base64url');

describe('cursor', () => {
  const values = { placedAt: PLACED_AT, id: ID };

  it('should round-trip a sort tuple through base64url', () => {
    const cursor = encodeCursor(values);

    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(cursor, undefined, schema).values).toEqual(values);
  });

  it('should round-trip with a matching scope', () => {
    expect(decodeCursor(encodeCursor(values, 'placedAt:desc'), 'placedAt:desc', schema).values).toEqual(values);
  });

  it('should reject a cursor presented under a different sort or filter scope', () => {
    expect(() => decodeCursor(encodeCursor(values, 'placedAt:desc'), 'price:asc', schema)).toThrow(InvalidCursorError);
    expect(() => decodeCursor(encodeCursor(values), 'price:asc', schema)).toThrow(InvalidCursorError);
    expect(() => decodeCursor(encodeCursor(values, 'x'), undefined, schema)).toThrow(InvalidCursorError);
  });

  it.each([
    ['empty', ''],
    ['not base64url', 'not a cursor!'],
    ['not json', Buffer.from('hello').toString('base64url')],
    ['json array', Buffer.from('[1]').toString('base64url')],
    ['json scalar', Buffer.from('42').toString('base64url')],
    ['json null', Buffer.from('null').toString('base64url')],
    ['numeric value', Buffer.from(`{"id":"${ID}","n":5}`).toString('base64url')],
    ['missing id', forge({ placedAt: 'x' })],
    ['oversize', 'a'.repeat(2000)],
  ])('should throw InvalidCursorError (a 400) for a malformed cursor: %s', (_label, raw) => {
    expect(() => decodeCursor(raw)).toThrow(InvalidCursorError);
  });

  it('should refuse to encode a tuple without an id or with the reserved key', () => {
    expect(() => encodeCursor({ placedAt: 'x' })).toThrow(TypeError);
    expect(() => encodeCursor({ id: '1', _s: 'x' })).toThrow(TypeError);
  });
});

describe('cursor shape validation', () => {
  it('should round-trip a tuple that matches the endpoint schema', () => {
    expect(decodeCursor(encodeCursor({ placedAt: PLACED_AT, id: ID }, 's'), 's', schema).values).toEqual({
      placedAt: PLACED_AT,
      id: ID,
    });
  });

  it('should accept a decimal sort column and reject exponent notation', () => {
    const amount = { amount: isCursorDecimal } as const;

    expect(decodeCursor(encodeCursor({ amount: '12.5', id: ID }), undefined, amount).values).toEqual({ amount: '12.5', id: ID });
    expect(() => decodeCursor(encodeCursor({ amount: '1e5', id: ID }), undefined, amount)).toThrow(InvalidCursorError);
  });

  it.each([
    ['a non-UUID id', { placedAt: PLACED_AT, id: '1; DROP TABLE x' }],
    ['a non-ISO date', { placedAt: 'yesterday', id: ID }],
    ['an impossible date', { placedAt: '2026-13-45T99:99:99.000Z', id: ID }],
    ['a missing schema key', { id: ID }],
    ['an extra key', { placedAt: PLACED_AT, id: ID, admin: 'true' }],
  ])('should reject a forged cursor with %s', (_label, body) => {
    expect(() => decodeCursor(forge(body), undefined, schema)).toThrow(InvalidCursorError);
  });

  it('should require a UUID id even without a schema', () => {
    expect(() => decodeCursor(forge({ id: 'not-a-uuid' }))).toThrow(InvalidCursorError);
  });
});

describe('buildCursorPage', () => {
  const rows = [1, 2, 3].map((n) => ({ id: `01930abc-0000-7000-8000-00000000000${n}`, n }));
  const cursorOf = (r: { id: string }): Record<string, string> => ({ id: r.id });

  it('should drop the extra row and issue a nextCursor when more exist', () => {
    const page = buildCursorPage(rows, 2, cursorOf);

    expect(page.data).toHaveLength(2);
    expect(page.meta.hasMore).toBe(true);
    expect(decodeCursor(page.meta.nextCursor ?? '').values).toEqual({ id: '01930abc-0000-7000-8000-000000000002' });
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
