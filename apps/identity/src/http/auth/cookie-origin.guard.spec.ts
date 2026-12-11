import type { ExecutionContext } from '@nestjs/common';

import { ForbiddenError } from '@lib/shared';

import { CookieOriginGuard } from './cookie-origin.guard';
import type { IdentityOptions } from '../../config/identity.options';

const guard = new CookieOriginGuard({ allowedOrigins: ['http://localhost:4200', 'https://shop.example.com'] } as unknown as IdentityOptions);
const ctx = (origin?: string): ExecutionContext =>
  ({ switchToHttp: () => ({ getRequest: () => ({ headers: origin === undefined ? {} : { origin } }) }) }) as unknown as ExecutionContext;

describe('CookieOriginGuard', () => {
  it('should allow a request with no Origin header (non-browser clients)', () => {
    expect(guard.canActivate(ctx())).toBe(true);
  });

  it('should allow an Origin that is in ALLOWED_ORIGINS', () => {
    expect(guard.canActivate(ctx('http://localhost:4200'))).toBe(true);
    expect(guard.canActivate(ctx('https://shop.example.com'))).toBe(true);
  });

  it.each(['https://evil.example', 'http://localhost:4200.evil.example', 'http://localhost:4201', 'null', ''])('should answer 403 for the Origin %p', (origin) => {
    expect(() => guard.canActivate(ctx(origin))).toThrow(ForbiddenError);
  });
});
