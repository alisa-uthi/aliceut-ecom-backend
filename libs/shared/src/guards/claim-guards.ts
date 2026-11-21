import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import type { AuthenticatedRequest, JwtClaims, Role } from './jwt-claims';
import { ROLES_KEY } from '../decorators/decorators';
import { EmailNotVerifiedError, ForbiddenError, SellerNotApprovedError, SellerSuspendedError, UnauthorizedError } from '../errors/shared-errors';


function claimsOf(context: ExecutionContext): JwtClaims {
  const user = context.switchToHttp().getRequest<AuthenticatedRequest>().user;
  if (!user) {
    // JwtAuthGuard must run first and attach the claims.
    throw new UnauthorizedError('Authentication required.');
  }
  return user;
}

/** BUYER / SELLER / ADMIN: claims contain at least one required role (auth-jwt-design 4.1). */
@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Role[] | undefined>(ROLES_KEY, [context.getHandler(), context.getClass()]);
    if (!required || required.length === 0) {
      return true;
    }
    const { roles } = claimsOf(context);
    if (!required.some((role) => roles.includes(role))) {
      throw new ForbiddenError('You do not have permission to perform this action.');
    }
    return true;
  }
}

@Injectable()
export class EmailVerifiedGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (claimsOf(context).email_verified !== true) {
      throw new EmailNotVerifiedError();
    }
    return true;
  }
}

@Injectable()
export class SellerApprovedGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (claimsOf(context).seller_kyc_status !== 'APPROVED') {
      throw new SellerNotApprovedError();
    }
    return true;
  }
}

@Injectable()
export class SellerNotSuspendedGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (claimsOf(context).seller_suspension_status === 'SUSPENDED') {
      throw new SellerSuspendedError();
    }
    return true;
  }
}
