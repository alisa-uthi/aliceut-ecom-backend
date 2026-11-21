import type { NextFunction, Request, Response } from 'express';

import { getCorrelationId } from './correlation-context';
import { CorrelationMiddleware, correlationMiddlewareFn, resolveCorrelationId } from './correlation.middleware';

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
  it('should reuse a client-supplied id, echo it and expose it through AsyncLocalStorage', () => {
    const out = run('client-id-1');

    expect(out.seenInside).toBe('client-id-1');
    expect(out.echoed).toEqual(['X-Correlation-ID', 'client-id-1']);
    expect(out.reqHeader).toBe('client-id-1');
  });

  it('should generate a UUIDv7 when the header is absent or empty', () => {
    for (const header of [undefined, '', '   ']) {
      const out = run(header);

      expect(out.seenInside).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
      expect(out.echoed).toEqual(['X-Correlation-ID', out.seenInside]);
    }
  });

  it('should replace an unsafe or oversize id rather than echo it (header injection)', () => {
    expect(resolveCorrelationId('a b\r\nSet-Cookie: x')).toMatch(/^[0-9a-f]{8}-/);
    expect(resolveCorrelationId('x'.repeat(200))).toMatch(/^[0-9a-f]{8}-/);
    expect(resolveCorrelationId(['first', 'second'])).toBe('first');
  });

  it('should work as a plain function for app.use()', () => {
    const next = jest.fn();
    const res = { setHeader: jest.fn() } as unknown as Response;

    correlationMiddlewareFn({ headers: {} } as unknown as Request, res, next);

    expect(next).toHaveBeenCalledTimes(1);
  });
});
