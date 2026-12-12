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

/** The one pino-http line per incoming call (ADR-0032). */
const callLines = (lines: Line[]): Line[] => lines.filter((l) => l['direction'] === 'incoming');

describe('AppLoggerModule (pino-http + LoggingInterceptor)', () => {
  it('should write exactly one line per call carrying both bodies, flat fields and the correlation ids', async () => {
    const { app, lines } = await boot(baseEnv);

    await request(app.getHttpServer() as App)
      .post('/api/v1/t/login')
      .set('X-Correlation-ID', UUID)
      .set('Authorization', 'Bearer secret-token')
      .send({ email: 'a@b.co', password: 'hunter2' })
      .expect(201);
    await settle();
    await app.close();

    const calls = callLines(lines);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      message: 'Incoming request',
      level: 'info',
      service: 'aliceut-api',
      direction: 'incoming',
      method: 'POST',
      url: '/api/v1/t/login',
      status: 201,
      correlationId: UUID,
      requestId: UUID,
      requestBody: { email: '[Redacted]', password: '[Redacted]' },
      responseBody: { data: { accessToken: '[Redacted]', echoed: 'a@b.co' } },
    });
    expect(typeof calls[0]?.['durationMs']).toBe('number');
    expect(typeof calls[0]?.['timestamp']).toBe('string');
    expect(JSON.stringify(calls[0]).match(/"correlationId"/g)).toHaveLength(1);
    const all = JSON.stringify(lines);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('secret-token');
    expect(all).not.toContain('tok-123');
  });

  it('should not use the retired keys or messages anywhere', async () => {
    const { app, lines } = await boot(baseEnv);

    await request(app.getHttpServer() as App).post('/api/v1/t/login').send({ email: 'a@b.co' }).expect(201);
    await settle();
    await app.close();

    for (const line of lines.filter((l) => l['direction'] !== undefined)) {
      expect(line).not.toHaveProperty('body');
      expect(line).not.toHaveProperty('statusCode');
      expect(line).not.toHaveProperty('req');
      expect(line).not.toHaveProperty('res');
    }
    const messages = lines.map((l) => l['message']);
    expect(messages).not.toContain('Response');
    expect(messages).not.toContain('request completed');
    expect(messages).not.toContain('request errored');
  });

  it('should not bind the req object to the domain lines of the request', async () => {
    const { app, lines, logger } = await boot(baseEnv);

    runWithCorrelation(JOB_ID, () => {
      logger.log({ message: 'Order placed', context: { orderId: 'o-1' } });
    });
    await request(app.getHttpServer() as App).post('/api/v1/t/login').send({ email: 'a@b.co' }).expect(201);
    await settle();
    await app.close();

    const domain = lines.find((l) => l['message'] === 'Order placed');
    expect(domain).not.toHaveProperty('req');
    expect(domain).not.toHaveProperty('requestBody');
    expect(domain).toMatchObject({ context: { orderId: 'o-1' } });
  });

  it('should truncate bodies over LOG_MAX_BODY_BYTES', async () => {
    const { app, lines } = await boot({ ...baseEnv, LOG_MAX_BODY_BYTES: '256' });

    await request(app.getHttpServer() as App).get('/api/v1/t/big').expect(200);
    await settle();
    await app.close();

    expect(callLines(lines)[0]?.['responseBody']).toMatchObject({ _truncated: true });
  });

  it('should honour LOG_SENSITIVE_KEYS overrides', async () => {
    const keys = 'password,token,authorization,cookie,taxid,secret,refreshtoken,verificationtoken,code,echoed';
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
      expect(callLines(lines)[0]).toMatchObject({ status: 200 });
    });

    it('should mask a sensitive query value in the one call line', async () => {
      const { app, lines } = await boot(baseEnv);

      await request(app.getHttpServer() as App).get('/api/v1/t/search?code=abc&q=shoes&token=t0k3n').expect(200);
      await settle();
      await app.close();

      const all = JSON.stringify(lines);
      expect(all).not.toContain('abc');
      expect(all).not.toContain('t0k3n');
      expect(callLines(lines)[0]?.['url']).toBe('/api/v1/t/search?code=[Redacted]&q=shoes&token=[Redacted]');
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

  describe('level and message follow the outcome (ADR-0032)', () => {
    it('should log a 400 validation error as one warn line with both bodies', async () => {
      const { app, lines } = await boot(baseEnv);

      await request(app.getHttpServer() as App).post('/api/v1/t/validated').send({ email: 'bad', password: 'hunter2' }).expect(400);
      await settle();
      await app.close();

      const calls = callLines(lines);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        message: 'Incoming request failed',
        level: 'warn',
        method: 'POST',
        status: 400,
        requestBody: { email: '[Redacted]', password: '[Redacted]' },
        responseBody: { statusCode: 400, error: 'BAD_REQUEST', message: 'Validation failed' },
      });
      expect(JSON.stringify(lines)).not.toContain('hunter2');
    });

    it('should log a 404 as one warn line and write no Server error line', async () => {
      const { app, lines } = await boot(baseEnv);

      await request(app.getHttpServer() as App).get('/api/v1/t/nowhere').expect(404);
      await settle();
      await app.close();

      const calls = callLines(lines);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ message: 'Incoming request failed', level: 'warn', status: 404, responseBody: { error: 'NOT_FOUND' } });
      expect(lines.some((l) => l['message'] === 'Server error')).toBe(false);
    });

    it('should log a 500 as one error call line plus one separate Server error diagnosis', async () => {
      const { app, lines } = await boot(baseEnv);

      await request(app.getHttpServer() as App).get('/api/v1/t/boom').expect(500);
      await settle();
      await app.close();

      const calls = callLines(lines);
      const diagnoses = lines.filter((l) => l['message'] === 'Server error');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        message: 'Incoming request failed',
        level: 'error',
        status: 500,
        responseBody: { error: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' },
      });
      // The call line is what the client saw: no stack, no internal message.
      expect(JSON.stringify(calls[0])).not.toMatch(/secret_table|stack/);
      expect(diagnoses).toHaveLength(1);
      expect(diagnoses[0]).toMatchObject({ level: 'error' });
      expect(diagnoses[0]).not.toHaveProperty('direction');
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
  const opts = buildPinoHttpOptions({ ...input, pretty: false });
  const req = (over: Record<string, unknown> = {}): never => ({ method: 'GET', url: '/x', headers: {}, ...over }) as never;
  const res = (status: number, body?: unknown): never =>
    ({ statusCode: status, locals: body === undefined ? {} : { responseBody: body } }) as never;

  it('should only enable the pretty transport when asked', () => {
    expect(buildPinoHttpOptions({ ...input, pretty: false })).not.toHaveProperty('transport');
    expect(buildPinoHttpOptions({ ...input, pretty: true })).toHaveProperty('transport.target', 'pino-pretty');
  });

  it('should keep the req and res objects off the lines and rename the timer to durationMs', () => {
    expect(opts.quietReqLogger).toBe(true);
    expect(opts.quietResLogger).toBe(true);
    expect(opts.customAttributeKeys).toEqual({ responseTime: 'durationMs' });
    expect(opts.serializers).toBeUndefined();
  });

  it('should still redact credential header paths as a backstop', () => {
    expect(opts.redact).toEqual({
      paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-api-key"]', 'res.headers["set-cookie"]'],
      censor: '[Redacted]',
    });
  });

  it.each([
    [200, false, 'info'],
    [201, false, 'info'],
    [400, false, 'warn'],
    [404, false, 'warn'],
    [499, false, 'warn'],
    [500, false, 'error'],
    [503, false, 'error'],
    [200, true, 'error'],
  ])('should log status %i (error=%p) at %s', (status, failed, level) => {
    const customLogLevel = opts.customLogLevel as (r: never, s: never, e?: Error) => string;

    expect(customLogLevel(req(), res(status), failed ? new Error('x') : undefined)).toBe(level);
  });

  it('should word the message by outcome', () => {
    const success = opts.customSuccessMessage as unknown as (r: never, s: never) => string;
    const failure = opts.customErrorMessage as unknown as () => string;

    expect(success(req(), res(200))).toBe('Incoming request');
    expect(success(req(), res(399))).toBe('Incoming request');
    expect(success(req(), res(404))).toBe('Incoming request failed');
    expect(failure()).toBe('Incoming request failed');
  });

  it('should build the flat call fields with masked url, sanitised requestBody and the stored responseBody', () => {
    const props = opts.customProps as (r: never, s: never) => Record<string, unknown>;

    expect(props(req({ method: 'POST', originalUrl: '/x?code=abc&q=1', body: { password: 'p', a: 1 } }), res(201, { data: 'ok' }))).toEqual({
      direction: 'incoming',
      method: 'POST',
      url: '/x?code=[Redacted]&q=1',
      status: 201,
      requestBody: { password: '[Redacted]', a: 1 },
      responseBody: { data: 'ok' },
    });
  });

  it('should leave requestBody and responseBody undefined when there are none', () => {
    const props = opts.customProps as (r: never, s: never) => Record<string, unknown>;

    expect(props(req(), res(200))).toMatchObject({ direction: 'incoming', status: 200, requestBody: undefined, responseBody: undefined });
  });

  it('should never throw while building the call fields', () => {
    const props = opts.customProps as (r: never, s: never) => Record<string, unknown>;
    // defineProperty: a getter in an object literal would fire when the fixture is spread.
    const hostile = req();
    Object.defineProperty(hostile, 'body', {
      get: (): never => {
        throw new Error('getter exploded');
      },
    });

    expect(props(hostile, res(200))).toEqual({ direction: 'incoming' });
  });

  it('should carry only the duration in the default success and error objects', () => {
    const success = opts.customSuccessObject as (r: never, s: never, v: unknown) => unknown;
    const failure = opts.customErrorObject as (r: never, s: never, e: Error, v: unknown) => unknown;

    expect(success(req(), res(200), { res: {}, durationMs: 7 })).toEqual({ durationMs: 7 });
    expect(failure(req(), res(500), new Error('x'), { res: {}, err: {}, durationMs: 9 })).toEqual({ durationMs: 9 });
  });
});
