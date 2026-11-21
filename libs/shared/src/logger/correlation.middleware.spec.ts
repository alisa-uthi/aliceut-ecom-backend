import type { NextFunction, Request, Response } from 'express';

import { correlationStorage, getCorrelationId } from './correlation-context';
import { CorrelationMiddleware, correlationMiddlewareFn, resolveCorrelationId } from './correlation.middleware';

const V7 = '019268ab-0000-7000-8000-000000000001';
const V4 = '550e8400-e29b-41d4-a716-446655440000';
const MINTED = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-/;

function run(header: string | undefined): { seenInside: string | undefined; echoed: unknown; reqHeader: unknown } {
  const headers: Record<string, string> = {};
  if (header !== undefined) {
    headers['x-correlation-id'] = header;
  }
  const req = { headers } as unknown as Request;
  const setHeader = jest.fn();
  const res = { setHeader } as unknown as Response;
  let seenInside: string | undefined;
  const next: NextFunction = () => {
    seenInside = getCorrelationId();
  };
  new CorrelationMiddleware().use(req, res, next);
  return { seenInside, echoed: setHeader.mock.calls[0], reqHeader: req.headers['x-correlation-id'] };
}

describe('CorrelationMiddleware', () => {
  it.each([V7, V4])('should reuse a client-supplied UUID (%s), echo it and expose it through AsyncLocalStorage', (id) => {
    const out = run(id);

    expect(out.seenInside).toBe(id);
    expect(out.echoed).toEqual(['X-Correlation-ID', id]);
    expect(out.reqHeader).toBe(id);
  });

  it('should generate a UUIDv7 when the header is absent or empty', () => {
    for (const header of [undefined, '', '   ']) {
      const out = run(header);

      expect(out.seenInside).toMatch(MINTED);
      expect(out.echoed).toEqual(['X-Correlation-ID', out.seenInside]);
    }
  });

  it.each(['abc-123', 'client-id-1', 'a b\r\nSet-Cookie: x', 'x'.repeat(200), '00000000-0000-0000-0000-000000000000'])(
    'should replace the non-UUID id %p with a minted UUIDv7',
    (given) => {
      const out = run(given);

      expect(out.seenInside).toMatch(MINTED);
      expect(out.seenInside).not.toBe(given);
    },
  );

  it('should take the first value of a repeated header', () => {
    expect(resolveCorrelationId([V7, V4])).toBe(V7);
  });

  it('should reuse an already-open context instead of nesting a second one', () => {
    const middleware = new CorrelationMiddleware();
    const req = { headers: { 'x-correlation-id': V4 } } as unknown as Request;
    const res = { setHeader: jest.fn() } as unknown as Response;
    const seen: Array<string | undefined> = [];

    correlationStorage.run({ correlationId: V7 }, () => {
      const outer = correlationStorage.getStore();
      middleware.use(req, res, () => {
        seen.push(getCorrelationId());
        expect(correlationStorage.getStore()).toBe(outer);
      });
    });

    expect(seen).toEqual([V7]);
    expect(res.setHeader).toHaveBeenCalledWith('X-Correlation-ID', V7);
  });

  it('should work as a plain function for app.use()', () => {
    const next = jest.fn();
    const res = { setHeader: jest.fn() } as unknown as Response;

    correlationMiddlewareFn({ headers: {} } as unknown as Request, res, next);

    expect(next).toHaveBeenCalledTimes(1);
  });
});
