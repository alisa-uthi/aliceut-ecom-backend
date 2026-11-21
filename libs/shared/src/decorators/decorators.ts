import { applyDecorators, createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Matches } from 'class-validator';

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
 * Up to 15 integer digits and 4 fractional digits: the NUMERIC(19,4) storage shape. The signed
 * variant is for adjustments and refunds; prices and amounts are unsigned by default.
 */
export const MONEY_PATTERN = /^\d{1,15}(\.\d{1,4})?$/;
export const SIGNED_MONEY_PATTERN = /^-?\d{1,15}(\.\d{1,4})?$/;

export interface ApiMoneyOptions {
  description?: string;
  /** Accept a leading minus sign. Default false. */
  signed?: boolean;
}

/**
 * A monetary DTO field: a decimal string on the wire, never a number, bounded to the
 * NUMERIC(19,4) shape. It replaces `@IsNumberString`, which accepts `1e5`, `-0`, `.5` and
 * arbitrarily long digit runs. The per-currency scale check (ADR-0017) still runs in the service.
 */
export function ApiMoney(options: ApiMoneyOptions = {}): PropertyDecorator {
  const signed = options.signed === true;
  return applyDecorators(
    ApiProperty({
      type: String,
      example: '99.99',
      description: options.description ?? 'Decimal amount as a string, e.g. "99.99"',
      pattern: (signed ? SIGNED_MONEY_PATTERN : MONEY_PATTERN).source,
    }),
    Matches(signed ? SIGNED_MONEY_PATTERN : MONEY_PATTERN, {
      message: ({ property }: { property: string }): string =>
        `${property} must be a decimal string with at most 15 integer and 4 fractional digits`,
    }),
  );
}
