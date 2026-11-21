import { applyDecorators, createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { IsNumberString } from 'class-validator';

import type { AuthenticatedRequest, JwtClaims, Role } from '../guards/jwt-claims';

export const ROLES_KEY = 'aliceut:roles';
export const SKIP_JWT_AUTH_KEY = 'aliceut:skip-jwt-auth';

/** Require any of the listed roles (read by RolesGuard). */
export const Roles = (...roles: Role[]): MethodDecorator & ClassDecorator => SetMetadata(ROLES_KEY, roles);

/** Exempt a route from the global JwtAuthGuard (PUBLIC endpoints). */
export const SkipJwtAuth = (): MethodDecorator & ClassDecorator => SetMetadata(SKIP_JWT_AUTH_KEY, true);

/** Injects the decoded JWT claims, or one claim when a key is given. */
export const CurrentUser = createParamDecorator(
  (key: keyof JwtClaims | undefined, ctx: ExecutionContext): unknown => {
    const user = ctx.switchToHttp().getRequest<AuthenticatedRequest>().user;
    return key && user ? user[key] : user;
  },
);

/**
 * A monetary DTO field: a decimal string on the wire, never a number
 * (`@IsNumberString`, not `@IsNumber`), documented as a string in OpenAPI.
 */
export function ApiMoney(description = 'Decimal amount as a string, e.g. "99.99"'): PropertyDecorator {
  return applyDecorators(
    ApiProperty({ type: String, example: '99.99', description }),
    IsNumberString({ no_symbols: false }),
  );
}
