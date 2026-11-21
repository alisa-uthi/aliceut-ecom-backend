import { Writable } from 'node:stream';

import { Controller, Get, Post, Body, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Logger } from 'nestjs-pino';
import request from 'supertest';
import type { App } from 'supertest/types';

import { AppLoggerModule } from './app-logger.module';
import { runWithCorrelation, setCurrentUserId } from './correlation-context';
import { CorrelationMiddleware } from './correlation.middleware';
import { buildLogConfig } from './log.config';
import { LoggingInterceptor } from './logging.interceptor';
import { buildPinoHttpOptions } from './pino-options';

@Controller('t')
class TController {
  @Post('login')
  login(@Body() body: Record<string, unknown>): { data: Record<string, unknown> } {
    return { data: { accessToken: 'tok-123', echoed: body['email'] } };
  }

  @Get('big')
  big(): { data: string } {
    return { data: 'x'.repeat(500) };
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
  await app.init();
  return { app, lines, logger };
}

const baseEnv = { SERVICE_NAME: 'aliceut-api', LOG_LEVEL: 'info', NODE_ENV: 'test' };

describe('AppLoggerModule (pino-http + LoggingInterceptor)', () => {
  it('should log the request envelope with service, correlation ids and a sanitised request body', async () => {
    const { app, lines } = await boot(baseEnv);

    await request(app.getHttpServer() as App)
      .post('/t/login')
      .set('X-Correlation-ID', 'corr-42')
      .set('Authorization', 'Bearer secret-token')
      .send({ email: 'a@b.co', password: 'hunter2' })
      .expect(201);
    await settle();
    await app.close();

    const completed = lines.find((l) => l['req'] !== undefined);
    expect(completed).toMatchObject({
      level: 'info',
      service: 'aliceut-api',
      correlationId: 'corr-42',
      requestId: 'corr-42',
    });
    expect(typeof completed?.['timestamp']).toBe('string');
    const raw = JSON.stringify(completed);
    expect(raw.match(/"correlationId"/g)).toHaveLength(1);
    const all = JSON.stringify(lines);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('secret-token');
    expect(all).not.toContain('tok-123');
  });

  it('should log the response body through LoggingInterceptor with sensitive keys masked', async () => {
    const { app, lines } = await boot(baseEnv);

    await request(app.getHttpServer() as App).post('/t/login').send({ email: 'a@b.co' }).expect(201);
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

    await request(app.getHttpServer() as App).get('/t/big').expect(200);
    await settle();
    await app.close();

    const response = lines.find((l) => l['body'] !== undefined);
    expect(response?.['body']).toMatchObject({ _truncated: true });
  });

  it('should honour LOG_SENSITIVE_KEYS overrides', async () => {
    const keys = 'password,token,authorization,cookie,taxid,secret,refreshtoken,echoed';
    const { app, lines } = await boot({ ...baseEnv, LOG_SENSITIVE_KEYS: keys });

    await request(app.getHttpServer() as App).post('/t/login').send({ email: 'a@b.co' }).expect(201);
    await settle();
    await app.close();

    expect(JSON.stringify(lines)).toContain('"echoed":"[Redacted]"');
  });

  it('should attach the ALS correlation context to application log lines', async () => {
    const { app, lines, logger } = await boot(baseEnv);

    runWithCorrelation('job-7', () => {
      setCurrentUserId('user-9');
      logger.log('Order placed', 'OrdersService');
    });
    await settle();
    await app.close();

    expect(lines.find((l) => l['message'] === 'Order placed')).toMatchObject({
      correlationId: 'job-7',
      requestId: 'job-7',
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
});

describe('buildPinoHttpOptions', () => {
  const input = { service: 's', level: 'info', sensitiveKeys: new Set(['password']), maxBodyLogBytes: 100 };

  it('should only enable the pretty transport when asked', () => {
    expect(buildPinoHttpOptions({ ...input, pretty: false })).not.toHaveProperty('transport');
    expect(buildPinoHttpOptions({ ...input, pretty: true })).toHaveProperty('transport.target', 'pino-pretty');
  });

  it('should redact the three header paths', () => {
    const opts = buildPinoHttpOptions({ ...input, pretty: false });

    expect(opts.redact).toEqual({
      paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]'],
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
});
