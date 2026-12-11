import { noStore } from './no-store.middleware';

describe('noStore', () => {
  it('should forbid caching and call next', () => {
    const headers: Record<string, string> = {};
    const next = jest.fn();

    noStore({} as never, { setHeader: (k: string, v: string) => (headers[k] = v) } as never, next);

    expect(headers).toEqual({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    expect(next).toHaveBeenCalledTimes(1);
  });
});
