import type { ExecutionContext } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { validate } from 'class-validator';

import { ApiMoney, CurrentUser, SKIP_JWT_AUTH_KEY, SkipJwtAuth } from './decorators';

class PriceDto {
  @ApiMoney()
  price!: string;
}

describe('decorators', () => {
  it('ApiMoney should accept decimal strings and reject JSON numbers', async () => {
    const ok = Object.assign(new PriceDto(), { price: '99.99' });
    const bad = Object.assign(new PriceDto(), { price: 99.99 as unknown as string });

    expect(await validate(ok)).toHaveLength(0);
    expect(await validate(bad)).toHaveLength(1);
  });

  it('SkipJwtAuth should set its metadata flag', () => {
    class C {
      @SkipJwtAuth()
      m(): void {
        return undefined;
      }
    }

    expect(Reflect.getMetadata(SKIP_JWT_AUTH_KEY, C.prototype.m)).toBe(true);
  });

  it('CurrentUser should return the claims or a single claim', () => {
    class C {
      m(@CurrentUser() user: unknown): unknown {
        return user;
      }
    }
    const meta = Reflect.getMetadata(ROUTE_ARGS_METADATA, C, 'm') as Record<
      string,
      { factory: (k: unknown, c: ExecutionContext) => unknown }
    >;
    const factory = Object.values(meta)[0]?.factory;
    const withUser = { switchToHttp: () => ({ getRequest: () => ({ user: { sub: 'u1' } }) }) } as unknown as ExecutionContext;
    const anonymous = { switchToHttp: () => ({ getRequest: () => ({}) }) } as unknown as ExecutionContext;
    if (!factory) {
      throw new Error('CurrentUser factory not registered');
    }

    expect(factory(undefined, withUser)).toEqual({ sub: 'u1' });
    expect(factory('sub', withUser)).toBe('u1');
    expect(factory('sub', anonymous)).toBeUndefined();
  });
});
