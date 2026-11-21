// TEMPORARY mock-trace: delete with apps/api/src/mock/ (see README.md in this folder).
import { HttpService } from '@nestjs/axios';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AxiosError, type AxiosAdapter, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import request from 'supertest';
import type { App } from 'supertest/types';


import { configureApp, configureObservability } from '@lib/shared';

import { applyTestEnv, buildApiTestEnv } from '../../../../tools/test-env';


type Line = Record<string, unknown>;

const CORRELATION_ID = '019268ab-0000-7000-8000-0000000000cc';

function reply(config: InternalAxiosRequestConfig, status: number, data: unknown): Promise<AxiosResponse> {
  const response: AxiosResponse = { data, status, statusText: String(status), headers: {}, config };
  if (status >= 400) {
    return Promise.reject(new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', config, undefined, response));
  }
  return Promise.resolve(response);
}

/** No real network: every outbound call is answered here, and the headers it carried are kept. */
const sent: Array<{ url: string; method: string; correlation: unknown }> = [];
const adapter: AxiosAdapter = (config) => {
  const url = config.url ?? '';
  const query = config.params as { _limit?: number } | undefined;
  sent.push({ url, method: String(config.method).toUpperCase(), correlation: config.headers.get('X-Correlation-ID') });
  if (url.endsWith('/does-not-exist')) {
    return reply(config, 404, {});
  }
  if (/\/users\/\d+$/.test(url)) {
    return reply(config, 200, { id: 2, name: 'Mock Author', email: 'author@example.test' });
  }
  if (/\/posts\/\d+$/.test(url)) {
    return reply(config, 200, { id: 2, userId: 2, title: 'remote post' });
  }
  if (url.endsWith('/posts') && config.method === 'post') {
    return reply(config, 201, { id: 101 });
  }
  return reply(config, 200, Array.from({ length: query?._limit ?? 1 }, (_, i) => ({ id: i + 1, title: `remote ${i + 1}` })));
};

let captured: Line[] = [];

/** pino writes one JSON line per call to stdout; capture the JSON lines and swallow them. */
function captureStdout(): jest.SpyInstance {
  return jest.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown): boolean => {
    for (const l of String(chunk).split(String.fromCharCode(10)).filter(Boolean)) {
      try {
        captured.push(JSON.parse(l) as Line);
      } catch {
        // Not a log line; ignore.
      }
    }
    return true;
  });
}

describe('TEMPORARY mock-trace routes', () => {
  let app: INestApplication;
  let restoreEnv: () => void;
  let stdout: jest.SpyInstance;
  const http = (): App => app.getHttpServer() as App;

  beforeAll(async () => {
    restoreEnv = applyTestEnv(buildApiTestEnv({ LOG_LEVEL: 'info' }));
    stdout = captureStdout();
    // The real AppModule (which imports MockModule) so config, logging and the mock wire exactly as in production.
    const { AppModule } = await import('../app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    // Swap the real transport for the adapter; the logging interceptors stay in front of it.
    moduleRef.get(HttpService).axiosRef.defaults.adapter = adapter;
    app = moduleRef.createNestApplication();
    // Exactly what main.ts runs: pino as Nest's logger, correlation context, the shared HTTP config.
    configureApp(app, configureObservability(app));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    stdout.mockRestore();
    restoreEnv();
  });

  beforeEach(() => {
    captured = [];
    sent.length = 0;
  });

  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 60));
  const messages = (): string[] => captured.map((l) => String(l['message']));
  const calls = (direction: 'incoming' | 'outgoing'): Line[] => captured.filter((l) => l['direction'] === direction);

  it('GET /mock/posts returns hardcoded and remote data and forwards the correlation id downstream', async () => {
    const res = await request(http()).get('/api/v1/mock/posts').set('X-Correlation-ID', CORRELATION_ID).expect(200);
    await settle();

    expect(res.body.data.hardcoded).toHaveLength(3);
    expect(res.body.data.remote).toHaveLength(3);
    expect(sent[0]).toMatchObject({ method: 'GET', correlation: CORRELATION_ID });
    expect(messages()).toEqual(expect.arrayContaining(['Listing posts', 'Outgoing request', 'Posts merged', 'Incoming request']));
  });

  it('should write exactly one line per call: one incoming and one outgoing, each with both bodies', async () => {
    await request(http()).get('/api/v1/mock/posts').set('X-Correlation-ID', CORRELATION_ID).expect(200);
    await settle();

    expect(calls('incoming')).toHaveLength(1);
    expect(calls('outgoing')).toHaveLength(1);
    expect(calls('incoming')[0]).toMatchObject({ message: 'Incoming request', method: 'GET', status: 200, responseBody: { data: { hardcoded: expect.any(Array) as unknown[] } } });
    expect(calls('outgoing')[0]).toMatchObject({ message: 'Outgoing request', method: 'GET', status: 200, responseBody: expect.any(Array) as unknown[] });
    expect(messages()).not.toContain('Outgoing response');
    expect(messages()).not.toContain('Response');
    expect(messages()).not.toContain('request completed');
  });

  it('should put every line of one request under the same correlationId', async () => {
    await request(http()).get('/api/v1/mock/posts').set('X-Correlation-ID', CORRELATION_ID).expect(200);
    await settle();

    const traced = captured.filter((l) => ['Listing posts', 'Outgoing request', 'Posts merged', 'Incoming request'].includes(String(l['message'])));
    expect(traced).toHaveLength(4);
    expect(new Set(traced.map((l) => l['correlationId']))).toEqual(new Set([CORRELATION_ID]));
  });

  it('should not bind the req object to the domain lines', async () => {
    await request(http()).get('/api/v1/mock/posts').expect(200);
    await settle();

    for (const message of ['Listing posts', 'Posts merged']) {
      expect(captured.find((l) => l['message'] === message)).not.toHaveProperty('req');
    }
  });

  it('GET /mock/posts/:id calls the post then its author, in order, and merges them', async () => {
    const res = await request(http()).get('/api/v1/mock/posts/2').set('X-Correlation-ID', CORRELATION_ID).expect(200);
    await settle();

    expect(res.body.data).toMatchObject({ hardcoded: { id: 2 }, post: { id: 2 }, author: { name: 'Mock Author' } });
    expect(sent.map((s) => s.url.replace(/^.*typicode\.com/, ''))).toEqual(['/posts/2', '/users/2']);
    expect(calls('outgoing')).toHaveLength(2);
  });

  it('POST /mock/orders returns money as strings, masks the password, and logs a domain line under context', async () => {
    const res = await request(http())
      .post('/api/v1/mock/orders')
      .set('X-Correlation-ID', CORRELATION_ID)
      .send({ postId: 1, quantity: 1, password: 'hunter2' })
      .expect(201);
    await settle();

    expect(res.body.data).toMatchObject({ totalAmount: '199.99', currency: 'THB', status: 'PLACED' });
    expect(typeof res.body.data.totalAmount).toBe('string');
    const domain = captured.find((l) => l['message'] === 'Mock order placed');
    expect(domain).toMatchObject({ context: { totalAmount: '199.99', currency: 'THB', orderId: expect.any(String) as string } });
    expect(domain).not.toHaveProperty('direction');
    expect(calls('incoming')[0]).toMatchObject({
      method: 'POST',
      status: 201,
      requestBody: { postId: 1, quantity: 1, password: '[Redacted]' },
      responseBody: { data: { totalAmount: '199.99' } },
    });
    expect(JSON.stringify(captured)).not.toContain('hunter2');
  });

  it('POST /mock/orders multiplies in decimal arithmetic', async () => {
    const res = await request(http()).post('/api/v1/mock/orders').send({ postId: 1, quantity: 3 }).expect(201);

    expect(res.body.data.totalAmount).toBe('599.97');
  });

  it('POST /mock/orders rejects an unknown field and an invalid quantity', async () => {
    await request(http()).post('/api/v1/mock/orders').send({ postId: 1, quantity: 1, admin: true }).expect(400);
    await request(http()).post('/api/v1/mock/orders').send({ postId: 1, quantity: 0 }).expect(400);
  });

  it('GET /mock/fail logs the downstream 404 once at warn and the inbound 502 once at error', async () => {
    const res = await request(http()).get('/api/v1/mock/fail').set('X-Correlation-ID', CORRELATION_ID).expect(502);
    await settle();

    expect(res.body).toEqual({ statusCode: 502, error: 'BAD_GATEWAY', message: 'Bad Gateway' });
    expect(calls('outgoing')).toHaveLength(1);
    expect(calls('outgoing')[0]).toMatchObject({
      message: 'Outgoing request failed',
      level: 'warn',
      status: 404,
      correlationId: CORRELATION_ID,
      context: { code: 'ERR_BAD_REQUEST' },
    });
    expect(calls('incoming')).toHaveLength(1);
    expect(calls('incoming')[0]).toMatchObject({
      message: 'Incoming request failed',
      level: 'error',
      status: 502,
      responseBody: { statusCode: 502, error: 'BAD_GATEWAY' },
    });
  });

  it('GET /mock/boom is an unexpected error: one 500 call line, one separate Server error line, no leak', async () => {
    const res = await request(http()).get('/api/v1/mock/boom').expect(500);
    await settle();

    expect(res.body).toEqual({ statusCode: 500, error: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred.' });
    expect(JSON.stringify(res.body)).not.toContain('mock boom');
    expect(calls('incoming')).toHaveLength(1);
    expect(calls('incoming')[0]).toMatchObject({ message: 'Incoming request failed', level: 'error', status: 500 });
    expect(JSON.stringify(calls('incoming')[0])).not.toContain('mock boom');
    expect(captured.filter((l) => l['message'] === 'Server error')).toHaveLength(1);
  });
});
