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

const ctx = (user?: JwtClaims): ExecutionContext =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
    getHandler: () => claims,
    getClass: () => RolesGuard,
  }) as unknown as ExecutionContext;

describe('RolesGuard', () => {
  const make = (required: string[] | undefined): RolesGuard => {
    const reflector = new Reflector();
    jest.spyOn(reflector, 'getAllAndOverride').mockReturnValue(required);
    return new RolesGuard(reflector);
  };

  it('should allow a route with no role requirement', () => {
    expect(make(undefined).canActivate(ctx(claims()))).toBe(true);
    expect(make([]).canActivate(ctx())).toBe(true);
  });

  it('should allow when any required role is held', () => {
    expect(make(['SELLER', 'BUYER']).canActivate(ctx(claims()))).toBe(true);
  });

  it('should forbid when no required role is held', () => {
    expect(() => make(['ADMIN']).canActivate(ctx(claims()))).toThrow(ForbiddenError);
  });

  it('should be unauthorised when claims are missing', () => {
    expect(() => make(['ADMIN']).canActivate(ctx())).toThrow(UnauthorizedError);
  });

  it('should store roles under the shared metadata key', () => {
    class C {
      @Roles('ADMIN')
      m(): void {
        return undefined;
      }
    }

    expect(Reflect.getMetadata(ROLES_KEY, C.prototype.m)).toEqual(['ADMIN']);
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
