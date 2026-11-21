import type { ExecutionContext } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { validate } from 'class-validator';

import { ApiMoney, CurrentUser, SKIP_JWT_AUTH_KEY, SkipJwtAuth } from './decorators';

class PriceDto {
  @ApiMoney()
  price!: string;
}

class AdjustmentDto {
  @ApiMoney({ signed: true })
  delta!: string;
}

const priceErrors = async (value: unknown): Promise<number> =>
  (await validate(Object.assign(new PriceDto(), { price: value }))).length;

const deltaErrors = async (value: unknown): Promise<number> =>
  (await validate(Object.assign(new AdjustmentDto(), { delta: value }))).length;

describe('ApiMoney', () => {
  it.each(['0', '99', '99.99', '0.0001', '123456789012345', '123456789012345.1234', '0.50'])(
    'should accept the amount %p',
    async (value) => {
      expect(await priceErrors(value)).toBe(0);
    },
  );

  it.each([
    ['a JSON number', 99.99],
    ['exponent notation', '1e5'],
    ['a leading minus when unsigned', '-1'],
    ['a plus sign', '+1'],
    ['a leading dot', '.5'],
    ['a trailing dot', '5.'],
    ['five fractional digits', '1.12345'],
    ['sixteen integer digits', '1234567890123456'],
    ['a hex literal', '0x10'],
    ['whitespace', ' 1'],
    ['an empty string', ''],
    ['a thousand-digit run', '9'.repeat(1000)],
    ['null', null],
  ])('should reject %s', async (_label, value) => {
    expect(await priceErrors(value)).toBe(1);
  });

  it('should accept a negative amount only when signed', async () => {
    expect(await deltaErrors('-12.5')).toBe(0);
    expect(await deltaErrors('12.5')).toBe(0);
    expect(await deltaErrors('--1')).toBe(1);
    expect(await deltaErrors('-1.12345')).toBe(1);
  });

  it('should name the field in the message', async () => {
    const [error] = await validate(Object.assign(new PriceDto(), { price: 'x' }));

    expect(Object.values(error?.constraints ?? {})[0]).toContain('price must be a decimal string');
  });
});

describe('decorators', () => {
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
