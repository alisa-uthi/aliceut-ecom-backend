import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { EmailVerifiedGuard, RolesGuard, SellerApprovedGuard, SellerNotSuspendedGuard } from './claim-guards';
import type { JwtClaims } from './jwt-claims';
import { ROLES_KEY, Roles } from '../decorators/decorators';
import {
  EmailNotVerifiedError,
  ForbiddenError,
  SellerNotApprovedError,
  SellerSuspendedError,
  UnauthorizedError,
} from '../errors/shared-errors';


const claims = (over: Partial<JwtClaims> = {}): JwtClaims => ({
  sub: 'u1',
  roles: ['BUYER'],
  email_verified: true,
  account_type: 'B2C',
  seller_kyc_status: null,
  seller_suspension_status: null,
  iat: 1,
  exp: 2,
  ...over,
});

/** Execution context over a real class and handler, so Reflector reads real decorator metadata. */
function ctxFor(controller: new () => object, handlerName: string, user?: JwtClaims): ExecutionContext {
  const handler = (controller.prototype as Record<string, () => void>)[handlerName] as () => void;
  return {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
    getHandler: () => handler,
    getClass: () => controller,
  } as unknown as ExecutionContext;
}

const ctx = (user?: JwtClaims): ExecutionContext =>
  ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as unknown as ExecutionContext;

@Roles('ADMIN')
class AdminController {
  inherited(): void {
    return undefined;
  }

  @Roles('BUYER')
  overridden(): void {
    return undefined;
  }
}

class OpenController {
  open(): void {
    return undefined;
  }

  @Roles('SELLER', 'ADMIN')
  either(): void {
    return undefined;
  }
}

describe('RolesGuard (real Reflector, decorated handlers)', () => {
  const guard = new RolesGuard(new Reflector());
  const buyer = claims({ roles: ['BUYER'] });
  const admin = claims({ roles: ['ADMIN'] });

  it('should allow a route with no role requirement', () => {
    expect(guard.canActivate(ctxFor(OpenController, 'open', buyer))).toBe(true);
    expect(guard.canActivate(ctxFor(OpenController, 'open'))).toBe(true);
  });

  it('should allow when any required role is held, and forbid otherwise', () => {
    expect(guard.canActivate(ctxFor(OpenController, 'either', admin))).toBe(true);
    expect(() => guard.canActivate(ctxFor(OpenController, 'either', buyer))).toThrow(ForbiddenError);
  });

  it('should apply the class decorator to a handler that has none', () => {
    expect(guard.canActivate(ctxFor(AdminController, 'inherited', admin))).toBe(true);
    expect(() => guard.canActivate(ctxFor(AdminController, 'inherited', buyer))).toThrow(ForbiddenError);
  });

  it('should let the handler decorator override the class decorator, not merge with it', () => {
    // Class says ADMIN, handler says BUYER: the handler wins, so a buyer passes and an admin does not.
    expect(guard.canActivate(ctxFor(AdminController, 'overridden', buyer))).toBe(true);
    expect(() => guard.canActivate(ctxFor(AdminController, 'overridden', admin))).toThrow(ForbiddenError);
  });

  it('should be unauthorised when claims are missing on a protected route', () => {
    expect(() => guard.canActivate(ctxFor(AdminController, 'inherited'))).toThrow(UnauthorizedError);
  });

  it('should store roles under the shared metadata key', () => {
    expect(Reflect.getMetadata(ROLES_KEY, AdminController)).toEqual(['ADMIN']);
    expect(Reflect.getMetadata(ROLES_KEY, AdminController.prototype.overridden)).toEqual(['BUYER']);
  });
});

describe('claim guards', () => {
  it('EmailVerifiedGuard should require email_verified === true', () => {
    expect(new EmailVerifiedGuard().canActivate(ctx(claims()))).toBe(true);
    expect(() => new EmailVerifiedGuard().canActivate(ctx(claims({ email_verified: false })))).toThrow(EmailNotVerifiedError);
  });

  it('SellerApprovedGuard should require seller_kyc_status APPROVED', () => {
    expect(new SellerApprovedGuard().canActivate(ctx(claims({ seller_kyc_status: 'APPROVED' })))).toBe(true);
    expect(() => new SellerApprovedGuard().canActivate(ctx(claims({ seller_kyc_status: 'PENDING_KYC' })))).toThrow(
      SellerNotApprovedError,
    );
  });

  it('SellerNotSuspendedGuard should reject only SUSPENDED', () => {
    expect(new SellerNotSuspendedGuard().canActivate(ctx(claims({ seller_suspension_status: 'ACTIVE' })))).toBe(true);
    expect(new SellerNotSuspendedGuard().canActivate(ctx(claims()))).toBe(true);
    expect(() => new SellerNotSuspendedGuard().canActivate(ctx(claims({ seller_suspension_status: 'SUSPENDED' })))).toThrow(
      SellerSuspendedError,
    );
  });
});
