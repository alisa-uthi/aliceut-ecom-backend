import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Body, Controller, Get, HttpCode, Post, Query, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { IsEmail } from 'class-validator';
import request from 'supertest';
import type { App } from 'supertest/types';

import { ApiMoney, AppError, configureApp, configureObservability, decodeCursor, PaginationQueryDto } from '@lib/shared';

import { AppModule } from '../src/app.module';
import { API_ENV_FILE_PATHS, apiEnvSchema } from '../src/config/env.validation';

class WidgetDto {
  @IsEmail()
  email!: string;

  @ApiMoney()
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

const UUID = '019268ab-0000-7000-8000-000000000001';
const UUID_V4 = '550e8400-e29b-41d4-a716-446655440000';

describe('api bootstrap (integration)', () => {
  let app: INestApplication;
  const http = (): App => app.getHttpServer() as App;

  beforeAll(async () => {
    process.env['NODE_ENV'] = 'test';
    process.env['LOG_LEVEL'] = 'fatal';
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [ProbeController],
    }).compile();
    app = moduleRef.createNestApplication();
    const logger = configureObservability(app);
    // The same default the real process gets from Joi, so the default list is exercised.
    configureApp(app, logger, { allowedOrigins: 'http://localhost:4200,http://localhost:4201,http://localhost:4202' });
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

  it('should return 400 with BAD_REQUEST and { field, message } entries for invalid input', async () => {
    const res = await request(http()).post('/api/v1/probe').send({ email: 'bad', price: '1' }).expect(400);

    expect(res.body).toEqual({
      statusCode: 400,
      error: 'BAD_REQUEST',
      message: 'Validation failed',
      errors: [{ field: 'email', message: 'email must be an email' }],
    });
  });

  it('should reject unknown fields rather than ignore them', async () => {
    const res = await request(http()).post('/api/v1/probe').send({ email: 'a@b.co', price: '1', role: 'ADMIN' }).expect(400);

    expect(res.body.errors).toEqual([{ field: 'role', message: 'property role should not exist' }]);
  });

  it('should accept only a bounded decimal string for an amount', async () => {
    await request(http()).post('/api/v1/probe').send({ email: 'a@b.co', price: 9.99 }).expect(400);
    await request(http()).post('/api/v1/probe').send({ email: 'a@b.co', price: '1e5' }).expect(400);
    await request(http()).post('/api/v1/probe').send({ email: 'a@b.co', price: '9.99' }).expect(201);
  });

  it('should answer a limit above 100 with 400, and a malformed cursor with INVALID_CURSOR', async () => {
    await request(http()).get('/api/v1/probe/page?limit=101').expect(400);
    const res = await request(http()).get('/api/v1/probe/page?cursor=%21%21%21').expect(400);

    expect(res.body).toEqual({ statusCode: 400, error: 'INVALID_CURSOR', message: 'The pagination cursor is invalid.' });
  });

  it('should map an AppError code and not leak its context', async () => {
    const res = await request(http()).get('/api/v1/probe/app-error').expect(404);

    expect(res.body).toEqual({ statusCode: 404, error: 'NOT_FOUND', message: 'Widget not found.' });
  });

  it('should hide an unexpected error behind INTERNAL_SERVER_ERROR', async () => {
    const res = await request(http()).get('/api/v1/probe/boom').expect(500);

    expect(res.body).toEqual({ statusCode: 500, error: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' });
    expect(JSON.stringify(res.body)).not.toContain('secret_table');
  });

  it('should return a NOT_FOUND envelope for an unknown route', async () => {
    const res = await request(http()).get('/api/v1/nope').expect(404);

    expect(res.body).toMatchObject({ statusCode: 404, error: 'NOT_FOUND' });
  });

  describe('correlation id', () => {
    it('should echo a client UUID of any version, success and error alike', async () => {
      const v7 = await request(http()).get('/api/v1/probe/page').set('X-Correlation-ID', UUID).expect(200);
      const v4 = await request(http()).get('/api/v1/probe/page').set('X-Correlation-ID', UUID_V4).expect(200);
      const onError = await request(http()).get('/api/v1/probe/boom').set('X-Correlation-ID', UUID).expect(500);

      expect(v7.headers['x-correlation-id']).toBe(UUID);
      expect(v4.headers['x-correlation-id']).toBe(UUID_V4);
      expect(onError.headers['x-correlation-id']).toBe(UUID);
    });

    it.each(['abc-123', 'not-a-uuid', 'a'.repeat(300), '00000000-0000-0000-0000-000000000000'])(
      'should replace the non-UUID client id %p with a minted UUIDv7',
      async (given) => {
        const res = await request(http()).get('/api/v1/probe/page').set('X-Correlation-ID', given).expect(200);

        expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/);
        expect(res.headers['x-correlation-id']).not.toBe(given);
      },
    );

    it('should generate one when the header is absent', async () => {
      const res = await request(http()).get('/api/v1/probe/page').expect(200);

      expect(res.headers['x-correlation-id']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
    });
  });

  describe('CORS', () => {
    it('should answer a preflight with the allowed headers and credentials', async () => {
      const res = await request(http())
        .options('/api/v1/probe/page')
        .set('Origin', 'http://localhost:4200')
        .set('Access-Control-Request-Method', 'GET')
        .set('Access-Control-Request-Headers', 'X-Correlation-ID, Idempotency-Key, Authorization, Content-Type')
        .expect(204);

      expect(res.headers['access-control-allow-origin']).toBe('http://localhost:4200');
      expect(res.headers['access-control-allow-credentials']).toBe('true');
      const allowed = String(res.headers['access-control-allow-headers']).toLowerCase();
      for (const header of ['content-type', 'authorization', 'x-correlation-id', 'idempotency-key']) {
        expect(allowed).toContain(header);
      }
    });

    it('should expose X-Correlation-ID on a normal cross-origin response', async () => {
      const res = await request(http()).get('/api/v1/probe/page').set('Origin', 'http://localhost:4201').expect(200);

      expect(res.headers['access-control-allow-origin']).toBe('http://localhost:4201');
      expect(String(res.headers['access-control-expose-headers']).toLowerCase()).toContain('x-correlation-id');
      expect(res.headers['x-correlation-id']).toBeDefined();
    });

    it('should expose it on an error response too', async () => {
      const res = await request(http()).get('/api/v1/probe/boom').set('Origin', 'http://localhost:4202').expect(500);

      expect(String(res.headers['access-control-expose-headers']).toLowerCase()).toContain('x-correlation-id');
    });

    it('should not grant an origin outside the allow-list', async () => {
      const res = await request(http()).get('/api/v1/probe/page').set('Origin', 'https://evil.example').expect(200);

      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });
});

describe('api env', () => {
  it('should reject a missing NODE_ENV and report every problem at once', () => {
    const { error } = apiEnvSchema.validate({ PORT: 'abc', JWT_SECRET: 'short' }, { abortEarly: false });

    expect(error?.details.map((d) => d.path[0])).toEqual(expect.arrayContaining(['NODE_ENV', 'PORT', 'JWT_SECRET']));
  });

  it('should apply defaults for a minimal environment, including the three portal origins', () => {
    const { value, error } = apiEnvSchema.validate({ NODE_ENV: 'test' });

    expect(error).toBeUndefined();
    expect(value).toMatchObject({
      PORT: 3000,
      SERVICE_NAME: 'aliceut-api',
      LOG_LEVEL: 'info',
      JWT_ACCESS_TTL_SECONDS: 900,
      ALLOWED_ORIGINS: 'http://localhost:4200,http://localhost:4201,http://localhost:4202',
    });
  });

  it('should measure JWT_SECRET in bytes, not characters', () => {
    const base = { NODE_ENV: 'test' };

    expect(apiEnvSchema.validate({ ...base, JWT_SECRET: 'x'.repeat(31) }).error).toBeDefined();
    expect(apiEnvSchema.validate({ ...base, JWT_SECRET: 'x'.repeat(32) }).error).toBeUndefined();
    // 16 two-byte characters: 16 characters but 32 bytes.
    expect(apiEnvSchema.validate({ ...base, JWT_SECRET: 'é'.repeat(16) }).error).toBeUndefined();
  });

  // Deferred (reported, to become a GitHub issue): coding-standards 6.2 marks DATABASE_URL,
  // JWT_SECRET, KAFKA_BROKERS and others required for `api`. They stay optional while nothing in
  // the process reads them, and each flips to required in the commit that wires its dependency.
  it('should keep infrastructure variables optional until their module is wired (documented deferral)', () => {
    const { error } = apiEnvSchema.validate({ NODE_ENV: 'test' });

    expect(error).toBeUndefined();
  });

  describe('env file locations (development-flow Step 2)', () => {
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), 'aliceut-env-'));
      mkdirSync(join(root, 'apps', 'api'), { recursive: true });
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    const boot = async (): Promise<string | undefined> => {
      delete process.env['SERVICE_NAME'];
      delete process.env['PORT'];
      const moduleRef = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            envFilePath: API_ENV_FILE_PATHS.map((p) => join(root, p)),
            validationSchema: apiEnvSchema,
          }),
        ],
      }).compile();
      const value = moduleRef.get(ConfigModule) && process.env['SERVICE_NAME'];
      await moduleRef.close();
      return value;
    };

    it('should name apps/api/.env first and the repo-root .env second', () => {
      expect(API_ENV_FILE_PATHS).toEqual(['apps/api/.env', '.env']);
    });

    it('should read apps/api/.env, and let it win over the root .env', async () => {
      writeFileSync(join(root, 'apps', 'api', '.env'), 'NODE_ENV=test\nSERVICE_NAME=from-app-file\n');
      writeFileSync(join(root, '.env'), 'NODE_ENV=test\nSERVICE_NAME=from-root-file\nPORT=4999\n');

      expect(await boot()).toBe('from-app-file');
      expect(process.env['PORT']).toBe('4999');
    });

    it('should fall back to the root .env when there is no app file', async () => {
      writeFileSync(join(root, '.env'), 'NODE_ENV=test\nSERVICE_NAME=from-root-file\n');

      expect(await boot()).toBe('from-root-file');
    });

    it('should fail to boot when the file sets an invalid value', async () => {
      writeFileSync(join(root, 'apps', 'api', '.env'), 'NODE_ENV=test\nPORT=not-a-port\n');

      await expect(boot()).rejects.toThrow(/PORT/);
    });
  });
});
