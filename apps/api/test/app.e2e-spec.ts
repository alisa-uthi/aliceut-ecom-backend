import { Body, Controller, Get, HttpCode, Post, Query, type INestApplication, type LoggerService } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { IsEmail, IsNumberString } from 'class-validator';
import request from 'supertest';
import type { App } from 'supertest/types';

import { AppError, CorrelationMiddleware, decodeCursor, PaginationQueryDto } from '@lib/shared';

import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { apiEnvSchema } from '../src/config/env.validation';

class WidgetDto {
  @IsEmail()
  email!: string;

  @IsNumberString()
  price!: string;
}

class WidgetGoneError extends AppError {
  readonly code = 'NOT_FOUND';
}

@Controller('probe')
class ProbeController {
  @Post()
  @HttpCode(201)
  create(@Body() dto: WidgetDto): { data: WidgetDto } {
    return { data: dto };
  }

  @Get('page')
  page(@Query() q: PaginationQueryDto): { limit: number; cursor: string | undefined } {
    if (q.cursor !== undefined) {
      decodeCursor(q.cursor);
    }
    return { limit: q.effectiveLimit, cursor: q.cursor };
  }

  @Get('app-error')
  appError(): never {
    throw new WidgetGoneError('Widget not found.', { table: 'catalog.widget' });
  }

  @Get('boom')
  boom(): never {
    throw new Error('select * from secret_table; at /srv/app/main.js:1');
  }
}

describe('api bootstrap (integration)', () => {
  let app: INestApplication;
  const logger: jest.Mocked<Pick<LoggerService, 'log' | 'error' | 'warn'>> = { log: jest.fn(), error: jest.fn(), warn: jest.fn() };
  const http = (): App => app.getHttpServer() as App;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['LOG_LEVEL'] = 'fatal';
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    configureApp(app, logger);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('should serve controllers under /api/v1 by default (URI versioning)', async () => {
    await request(http()).get('/api/v1/probe/page').expect(200).expect({ limit: 20 });
    await request(http()).get('/api/probe/page').expect(404);
    await request(http()).get('/probe/page').expect(404);
  });

  it('should return 400 with { field, message } entries for invalid input', async () => {
    const res = await request(http()).post('/api/v1/probe').send({ email: 'bad', price: '1' }).expect(400);

    expect(res.body).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      message: 'Validation failed',
      errors: [{ field: 'email', message: 'email must be an email' }],
    });
  });

  it('should reject unknown fields rather than ignore them', async () => {
    const res = await request(http()).post('/api/v1/probe').send({ email: 'a@b.co', price: '1', role: 'ADMIN' }).expect(400);

    expect(res.body.errors).toEqual([{ field: 'role', message: 'property role should not exist' }]);
  });

  it('should reject a JSON number for an amount and accept the string form', async () => {
    await request(http()).post('/api/v1/probe').send({ email: 'a@b.co', price: 9.99 }).expect(400);
    await request(http()).post('/api/v1/probe').send({ email: 'a@b.co', price: '9.99' }).expect(201);
  });

  it('should answer a limit above 100 with 400, and a malformed cursor with 400', async () => {
    await request(http()).get('/api/v1/probe/page?limit=101').expect(400);
    const res = await request(http()).get('/api/v1/probe/page?cursor=%21%21%21').expect(400);

    expect(res.body).toEqual({ statusCode: 400, error: 'INVALID_CURSOR', message: 'The pagination cursor is invalid.' });
  });

  it('should map an AppError code and not leak its context', async () => {
    const res = await request(http()).get('/api/v1/probe/app-error').expect(404);

    expect(res.body).toEqual({ statusCode: 404, error: 'NOT_FOUND', message: 'Widget not found.' });
  });

  it('should hide an unexpected error behind a generic 500', async () => {
    const res = await request(http()).get('/api/v1/probe/boom').expect(500);

    expect(res.body).toEqual({ statusCode: 500, error: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' });
    expect(JSON.stringify(res.body)).not.toContain('secret_table');
    expect(logger.error).toHaveBeenCalled();
  });

  it('should echo a client correlation id, generate one when absent, and echo it on errors too', async () => {
    const given = await request(http()).get('/api/v1/probe/page').set('X-Correlation-ID', 'abc-123').expect(200);
    const generated = await request(http()).get('/api/v1/probe/page').expect(200);
    const onError = await request(http()).get('/api/v1/probe/boom').set('X-Correlation-ID', 'err-1').expect(500);

    expect(given.headers['x-correlation-id']).toBe('abc-123');
    expect(generated.headers['x-correlation-id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    expect(onError.headers['x-correlation-id']).toBe('err-1');
  });

  it('should return a standard 404 envelope for an unknown route', async () => {
    const res = await request(http()).get('/api/v1/nope').expect(404);

    expect(res.body).toMatchObject({ statusCode: 404, error: 'Not Found' });
  });
});

describe('api env validation', () => {
  it('should reject a missing NODE_ENV and report every problem at once', () => {
    const { error } = apiEnvSchema.validate({ PORT: 'abc', JWT_SECRET: 'short' }, { abortEarly: false });

    expect(error?.details.map((d) => d.path[0])).toEqual(expect.arrayContaining(['NODE_ENV', 'PORT', 'JWT_SECRET']));
  });

  it('should apply defaults for a minimal environment', () => {
    const { value, error } = apiEnvSchema.validate({ NODE_ENV: 'test' });

    expect(error).toBeUndefined();
    expect(value).toMatchObject({ PORT: 3000, SERVICE_NAME: 'aliceut-api', LOG_LEVEL: 'info', JWT_ACCESS_TTL_SECONDS: 900 });
  });

  it('should make the app fail to boot when validation fails', async () => {
    const saved = process.env['NODE_ENV'];
    delete process.env['NODE_ENV'];
    try {
      await expect(
        Test.createTestingModule({
          imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, validationSchema: apiEnvSchema })],
        }).compile(),
      ).rejects.toThrow(/NODE_ENV/);
    } finally {
      process.env['NODE_ENV'] = saved;
    }
  });

  it('should keep CorrelationMiddleware exported for composition roots', () => {
    expect(CorrelationMiddleware).toBeDefined();
  });
});
