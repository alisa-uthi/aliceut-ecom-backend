import { BadRequestException } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsEmail, IsNumberString, IsString, ValidateNested } from 'class-validator';

import { createGlobalValidationPipe, flattenValidationErrors, GLOBAL_VALIDATION_PIPE_OPTIONS } from './validation';

class ItemDto {
  @IsString()
  sku!: string;
}

class SampleDto {
  @IsEmail()
  email!: string;

  @IsNumberString()
  price!: string;

  @ValidateNested({ each: true })
  @Type(() => ItemDto)
  items!: ItemDto[];
}

async function failure(body: unknown): Promise<Record<string, unknown>> {
  const pipe = createGlobalValidationPipe();
  try {
    await pipe.transform(body, { type: 'body', metatype: SampleDto });
  } catch (e) {
    expect(e).toBeInstanceOf(BadRequestException);
    return (e as BadRequestException).getResponse() as Record<string, unknown>;
  }
  throw new Error('expected validation to fail');
}

describe('global validation pipe', () => {
  it('should use whitelist, forbidNonWhitelisted, transform and no implicit conversion', () => {
    expect(GLOBAL_VALIDATION_PIPE_OPTIONS).toMatchObject({
      validationError: { target: false, value: false },
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: false },
    });
  });

  it('should return 400 with the envelope and a { field, message } array', async () => {
    const body = await failure({ email: 'nope', price: '9.99', items: [{ sku: 'a' }] });

    expect(body).toMatchObject({
      statusCode: 400,
      error: 'BAD_REQUEST',
      message: 'Validation failed',
      errors: [{ field: 'email', message: 'email must be an email' }],
    });
  });

  it('should reject unknown fields instead of ignoring them (US-P-09)', async () => {
    const body = await failure({ email: 'a@b.co', price: '9.99', items: [], isAdmin: true });

    expect(body['errors']).toEqual([{ field: 'isAdmin', message: 'property isAdmin should not exist' }]);
  });

  it('should reject a JSON number for a monetary field', async () => {
    const body = await failure({ email: 'a@b.co', price: 9.99, items: [] });

    expect(body['errors']).toEqual([{ field: 'price', message: 'price must be a number string' }]);
  });

  it('should report nested field paths', async () => {
    const body = await failure({ email: 'a@b.co', price: '1', items: [{ sku: 5 }] });

    expect(body['errors']).toEqual([{ field: 'items.0.sku', message: 'sku must be a string' }]);
  });

  it('should pass a valid body through as a class instance', async () => {
    const out: unknown = await createGlobalValidationPipe().transform(
      { email: 'a@b.co', price: '1', items: [{ sku: 'x' }] },
      { type: 'body', metatype: SampleDto },
    );

    expect(out).toBeInstanceOf(SampleDto);
  });

  it('should not echo the rejected value or target object back through the error tree', async () => {
    const pipe = createGlobalValidationPipe();
    let raw: unknown;
    try {
      await pipe.transform({ email: 'hunter2-not-an-email', price: '1', items: [] }, { type: 'body', metatype: SampleDto });
    } catch (e) {
      raw = (e as BadRequestException).getResponse();
    }

    expect(raw).toBeDefined();
    expect(JSON.stringify(raw)).not.toContain('hunter2-not-an-email');
  });

  it('should flatten an error tree with no constraints', () => {
    expect(flattenValidationErrors([{ property: 'a', children: [] }])).toEqual([]);
  });
});
