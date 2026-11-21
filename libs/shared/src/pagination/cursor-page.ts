import { encodeCursor, type CursorValues } from './cursor';

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;

/** List envelope. No total, no page, no offset: a cursor query cannot produce one. */
export interface CursorPage<T> {
  data: T[];
  meta: {
    nextCursor: string | null;
    hasMore: boolean;
  };
}

/**
 * Turn a `LIMIT limit + 1` result into a page. The extra row only decides `hasMore`; it is
 * never returned. `cursorOf` maps the last returned row to its sort tuple.
 */
export function buildCursorPage<T>(
  rows: readonly T[],
  limit: number,
  cursorOf: (row: T) => CursorValues,
  scope?: string,
): CursorPage<T> {
  const hasMore = rows.length > limit;
  const data = rows.slice(0, limit);
  const last = data[data.length - 1];
  return {
    data,
    meta: {
      nextCursor: hasMore && last !== undefined ? encodeCursor(cursorOf(last), scope) : null,
      hasMore,
    },
  };
}

/** Rows to fetch for a page: one more than the page size. */
export function fetchSize(limit: number): number {
  return limit + 1;
}
