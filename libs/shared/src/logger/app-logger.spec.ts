import { Writable } from 'node:stream';

import { Body, Controller, Get, Post, Res, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { IsEmail } from 'class-validator';
import type { Response } from 'express';
import { Logger } from 'nestjs-pino';
import request from 'supertest';
import type { App } from 'supertest/types';


import { AppLoggerModule } from './app-logger.module';
import { runWithCorrelation, setCurrentUserId } from './correlation-context';
import { CorrelationMiddleware } from './correlation.middleware';
import { buildLogConfig } from './log.config';
import { LoggingInterceptor } from './logging.interceptor';
import { buildPinoHttpOptions } from './pino-options';
import { configureApp } from '../http/configure-app';
import { Money } from '../money/money.vo';

const UUID = '019268ab-0000-7000-8000-00000000002a';
const JOB_ID = '019268ab-0000-7000-8000-000000000007';

class LoginDto {
  @IsEmail()
  email!: string;
}

@Controller('t')
class TController {
  @Post('validated')
  validated(@Body() dto: LoginDto): { data: LoginDto } {
    return { data: dto };
  }

  @Get('boom')
  boom(): never {
    throw new Error('select * from secret_table');
  }

  @Post('login')
  login(@Body() body: Record<string, unknown>): { data: Record<string, unknown> } {
    return { data: { accessToken: 'tok-123', echoed: body['email'] } };
  }

  @Get('big')
  big(): { data: string } {
    return { data: 'x'.repeat(500) };
  }

  @Get('session')
  session(@Res({ passthrough: true }) res: Response): { data: string } {
    res.setHeader('Set-Cookie', 'refresh=top-secret-cookie; HttpOnly');
    return { data: 'ok' };
  }

  @Get('search')
  search(): { data: string } {
    return { data: 'ok' };
  }

  @Get('money')
  money(): { data: Money } {
    // A Money reaching a response is a defect (its toJSON throws); logging must not make it worse.
    return { data: Money.of('1', 'USD') };
  }
}

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 50));

type Line = Record<string, unknown>;

// nestjs-pino keeps one static root logger bound to the first destination, so every boot in this
// file shares one sink and each test swaps in a fresh capture array.
let captured: Line[] = [];
const sharedSink = new Writable({
  write(chunk: Buffer, _enc, cb): void {
    for (const l of chunk.toString().split('\n').filter(Boolean)) {
      captured.push(JSON.parse(l) as Line);
    }
    cb();
  },
});

async function boot(env: Record<string, string>): Promise<{ app: INestApplication; lines: Line[]; logger: Logger }> {
  const lines: Line[] = [];
  captured = lines;
  // log.config reads process.env, exactly as observability.md 2 specifies.
  for (const k of ['LOG_MAX_BODY_BYTES', 'LOG_SENSITIVE_KEYS']) {
    delete process.env[k];
  }
  Object.assign(process.env, env);
  const moduleRef = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => env] }),
      AppLoggerModule.forRoot(sharedSink),
    ],
    controllers: [TController],
    providers: [{ provide: APP_INTERCEPTOR, useExisting: LoggingInterceptor }],
  }).compile();
  const app = moduleRef.createNestApplication({ bufferLogs: false });
  app.use((req: never, res: never, next: () => void) => new CorrelationMiddleware().use(req, res, next));
  const logger = app.get(Logger);
  configureApp(app, logger);
  await app.init();
  return { app, lines, logger };
}

const baseEnv = { SERVICE_NAME: 'aliceut-api', LOG_LEVEL: 'info', NODE_ENV: 'test' };

describe('AppLoggerModule (pino-http + LoggingInterceptor)', () => {
  it('should log the request envelope with service, correlation ids and a sanitised request body', async () => {
    const { app, lines } = await boot(baseEnv);

    await request(app.getHttpServer() as App)
      .post('/api/v1/t/login')
      .set('X-Correlation-ID', UUID)
      .set('Authorization', 'Bearer secret-token')
      .send({ email: 'a@b.co', password: 'hunter2' })
      .expect(201);
    await settle();
    await app.close();

    const completed = lines.find((l) => l['req'] !== undefined);
    expect(completed).toMatchObject({
      level: 'info',
      service: 'aliceut-api',
      correlationId: UUID,
      requestId: UUID,
    });
    expect(typeof completed?.['timestamp']).toBe('string');
    expect(JSON.stringify(completed).match(/"correlationId"/g)).toHaveLength(1);
    const all = JSON.stringify(lines);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('secret-token');
    expect(all).not.toContain('tok-123');
  });

  it('should log the response body through LoggingInterceptor with sensitive keys masked', async () => {
    const { app, lines } = await boot(baseEnv);

    await request(app.getHttpServer() as App).post('/api/v1/t/login').send({ email: 'a@b.co' }).expect(201);
    await settle();
    await app.close();

    const response = lines.find((l) => l['message'] === 'Response');
    expect(response).toMatchObject({
      direction: 'outgoing',
      method: 'POST',
      statusCode: 201,
      body: { data: { accessToken: '[Redacted]', echoed: 'a@b.co' } },
    });
  });

  it('should truncate bodies over LOG_MAX_BODY_BYTES', async () => {
    const { app, lines } = await boot({ ...baseEnv, LOG_MAX_BODY_BYTES: '256' });

    await request(app.getHttpServer() as App).get('/api/v1/t/big').expect(200);
    await settle();
    await app.close();

    const response = lines.find((l) => l['message'] === 'Response');
    expect(response?.['body']).toMatchObject({ _truncated: true });
  });

  it('should honour LOG_SENSITIVE_KEYS overrides', async () => {
    const keys = 'password,token,authorization,cookie,taxid,secret,refreshtoken,echoed';
    const { app, lines } = await boot({ ...baseEnv, LOG_SENSITIVE_KEYS: keys });

    await request(app.getHttpServer() as App).post('/api/v1/t/login').send({ email: 'a@b.co' }).expect(201);
    await settle();
    await app.close();

    expect(JSON.stringify(lines)).toContain('"echoed":"[Redacted]"');
  });

  describe('response and URL hygiene', () => {
    it('should keep a Set-Cookie response header out of the output', async () => {
      const { app, lines } = await boot(baseEnv);

      await request(app.getHttpServer() as App).get('/api/v1/t/session').expect(200);
      await settle();
      await app.close();

      const all = JSON.stringify(lines);
      expect(all).not.toContain('top-secret-cookie');
      expect(all.toLowerCase()).not.toContain('set-cookie');
      const completed = lines.find((l) => l['res'] !== undefined);
      expect(completed?.['res']).toEqual({ statusCode: 200 });
    });

    it('should mask a sensitive query value in both the request line and the response line', async () => {
      const { app, lines } = await boot(baseEnv);

      await request(app.getHttpServer() as App).get('/api/v1/t/search?code=abc&q=shoes&token=t0k3n').expect(200);
      await settle();
      await app.close();

      const all = JSON.stringify(lines);
      expect(all).not.toContain('abc');
      expect(all).not.toContain('t0k3n');
      expect(all).toContain('q=shoes');
      expect(all).toContain('code=[Redacted]');
      const response = lines.find((l) => l['message'] === 'Response');
      expect(response?.['url']).toBe('/api/v1/t/search?code=[Redacted]&q=shoes&token=[Redacted]');
    });

    it('should never fail a response because the body cannot be logged', async () => {
      const { app } = await boot(baseEnv);

      // The Money in the body makes the response itself fail (its toJSON throws, by design);
      // what matters is that the interceptor's sanitiser did not throw first and mask the cause.
      const res = await request(app.getHttpServer() as App).get('/api/v1/t/money');
      await settle();
      await app.close();

      expect(res.status).toBe(500);
    });
  });

  describe('error responses are logged too', () => {
    it('should log the sanitised body of a 400 validation error with its errors array', async () => {
      const { app, lines } = await boot(baseEnv);

      await request(app.getHttpServer() as App).post('/api/v1/t/validated').send({ email: 'bad', password: 'hunter2' }).expect(400);
      await settle();
      await app.close();

      const response = lines.find((l) => l['message'] === 'Response' && l['statusCode'] === 400);
      expect(response).toMatchObject({
        direction: 'outgoing',
        method: 'POST',
        statusCode: 400,
        body: { statusCode: 400, error: 'BAD_REQUEST', message: 'Validation failed' },
      });
      expect(JSON.stringify(lines)).not.toContain('hunter2');
    });

    it('should log a 404 response line and no error-level line', async () => {
      const { app, lines } = await boot(baseEnv);

      await request(app.getHttpServer() as App).get('/api/v1/t/nowhere').expect(404);
      await settle();
      await app.close();

      expect(lines.find((l) => l['message'] === 'Response' && l['statusCode'] === 404)).toMatchObject({
        body: { error: 'NOT_FOUND' },
      });
      expect(lines.some((l) => l['message'] === 'Server error')).toBe(false);
    });

    it('should log a 500 as a client-facing response line plus one separate server-error diagnosis', async () => {
      const { app, lines } = await boot(baseEnv);

      await request(app.getHttpServer() as App).get('/api/v1/t/boom').expect(500);
      await settle();
      await app.close();

      const response = lines.find((l) => l['message'] === 'Response' && l['statusCode'] === 500);
      const diagnoses = lines.filter((l) => l['message'] === 'Server error');
      expect(response).toMatchObject({ body: { error: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' } });
      expect(JSON.stringify(response)).not.toContain('secret_table');
      expect(diagnoses).toHaveLength(1);
      expect(diagnoses[0]).toMatchObject({ level: 'error' });
      expect(JSON.stringify(diagnoses[0])).toContain('secret_table');
    });
  });

  describe('log line shape (observability.md 3)', () => {
    it('should nest domain data under context so a field named like an envelope key cannot collide', async () => {
      const { app, lines, logger } = await boot(baseEnv);

      runWithCorrelation(JOB_ID, () => {
        logger.log({ message: 'Order placed', context: { service: 'evil', level: 'trace', correlationId: 'x', orderId: 'o-1' } });
      });
      await settle();
      await app.close();

      const line = lines.find((l) => l['message'] === 'Order placed');
      expect(line).toMatchObject({
        service: 'aliceut-api',
        level: 'info',
        correlationId: JOB_ID,
        context: { service: 'evil', level: 'trace', correlationId: 'x', orderId: 'o-1' },
      });
    });

    it('should attach the ALS correlation context to application log lines', async () => {
      const { app, lines, logger } = await boot(baseEnv);

      runWithCorrelation(JOB_ID, () => {
        setCurrentUserId('user-9');
        logger.log('Order placed', 'OrdersService');
      });
      await settle();
      await app.close();

      expect(lines.find((l) => l['message'] === 'Order placed')).toMatchObject({
        correlationId: JOB_ID,
        requestId: JOB_ID,
        userId: 'user-9',
        module: 'OrdersService',
        service: 'aliceut-api',
      });
    });

    it('should emit null correlation outside any context', async () => {
      const { app, lines, logger } = await boot(baseEnv);

      logger.log('boot');
      await settle();
      await app.close();

      expect(lines.find((l) => l['message'] === 'boot')).toMatchObject({ correlationId: null, userId: null });
    });
  });
});

describe('buildLogConfig', () => {
  it('should default keys and body size', () => {
    const cfg = buildLogConfig({});

    expect(cfg.maxBodyLogBytes).toBe(4096);
    expect(cfg.sensitiveKeys).toContain('taxid');
  });

  it('should read overrides and ignore a non-positive size', () => {
    expect(buildLogConfig({ LOG_MAX_BODY_BYTES: '9000' }).maxBodyLogBytes).toBe(9000);
    expect(buildLogConfig({ LOG_MAX_BODY_BYTES: '-1' }).maxBodyLogBytes).toBe(4096);
    expect(buildLogConfig({ LOG_MAX_BODY_BYTES: 'abc' }).maxBodyLogBytes).toBe(4096);
  });

  it('should clamp an oversized LOG_MAX_BODY_BYTES to 64 KB', () => {
    expect(buildLogConfig({ LOG_MAX_BODY_BYTES: '99999999' }).maxBodyLogBytes).toBe(65536);
  });
});

describe('buildPinoHttpOptions', () => {
  const input = { service: 's', level: 'info', sensitiveKeys: new Set(['password']), maxBodyLogBytes: 100 };

  it('should only enable the pretty transport when asked', () => {
    expect(buildPinoHttpOptions({ ...input, pretty: false })).not.toHaveProperty('transport');
    expect(buildPinoHttpOptions({ ...input, pretty: true })).toHaveProperty('transport.target', 'pino-pretty');
  });

  it('should redact request credentials and the Set-Cookie response header', () => {
    const opts = buildPinoHttpOptions({ ...input, pretty: false });

    expect(opts.redact).toEqual({
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'res.headers["set-cookie"]',
      ],
      censor: '[Redacted]',
    });
  });

  it('should serialise a request without a body and sanitise one with a body', () => {
    const serializer = buildPinoHttpOptions({ ...input, pretty: false }).serializers?.['req'] as (r: unknown) => unknown;

    expect(serializer({ method: 'GET', url: '/x' })).toEqual({ method: 'GET', url: '/x', body: undefined });
    expect(serializer({ method: 'POST', url: '/x', raw: { body: { password: 'p', a: 1 } } })).toEqual({
      method: 'POST',
      url: '/x',
      body: { password: '[Redacted]', a: 1 },
    });
  });

  it('should keep only the status code of a response', () => {
    const serializer = buildPinoHttpOptions({ ...input, pretty: false }).serializers?.['res'] as (r: unknown) => unknown;

    expect(serializer({ statusCode: 204, headers: { 'set-cookie': 'x' } })).toEqual({ statusCode: 204 });
  });
});
