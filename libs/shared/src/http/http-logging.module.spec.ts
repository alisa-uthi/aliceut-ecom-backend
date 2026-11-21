import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { HttpService } from '@nestjs/axios';
import { Controller, Get, Global, Injectable, Module, type LoggerService } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import axios, { AxiosError, type AxiosInstance } from 'axios';
import { Logger } from 'nestjs-pino';
import { firstValueFrom } from 'rxjs';

import { attachHttpLogging, DEFAULT_OUTGOING_TIMEOUT_MS, HttpLoggingModule } from './http-logging.module';
import { runWithCorrelation } from '../logger/correlation-context';
import { buildSanitizer, DEFAULT_SENSITIVE_KEYS } from '../logger/log-sanitizer';
import { Money } from '../money/money.vo';


const CORRELATION_ID = '019268ab-0000-7000-8000-0000000000cc';

interface Seen {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

/** A local server: replies per path, remembers what it received. Never touches the internet. */
function startServer(seen: Seen[]): Promise<{ server: Server; base: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url?.startsWith('/missing')) {
        res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'nope', token: 'resp-secret' }));
      } else if (req.url?.startsWith('/fivehundred')) {
        res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'down' }));
      } else if (req.url?.startsWith('/slow')) {
        setTimeout(() => res.writeHead(200).end('late'), 500);
      } else {
        res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=top-secret' }).end(JSON.stringify({ ok: true, token: 'resp-secret' }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  });
}

type Recorded = Array<{ level: 'log' | 'warn' | 'error'; entry: Record<string, unknown> }>;

function recordingLogger(): { logger: LoggerService; lines: Recorded } {
  const lines: Recorded = [];
  const logger: LoggerService = {
    log: (m: unknown) => void lines.push({ level: 'log', entry: m as Record<string, unknown> }),
    warn: (m: unknown) => void lines.push({ level: 'warn', entry: m as Record<string, unknown> }),
    error: (m: unknown) => void lines.push({ level: 'error', entry: m as Record<string, unknown> }),
  };
  return { logger, lines };
}

describe('attachHttpLogging', () => {
  let server: Server;
  let base: string;
  let seen: Seen[];
  let client: AxiosInstance;
  let rec: ReturnType<typeof recordingLogger>;
  const keys = new Set(DEFAULT_SENSITIVE_KEYS);

  beforeAll(async () => {
    seen = [];
    ({ server, base } = await startServer(seen));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    seen.length = 0;
    rec = recordingLogger();
    client = axios.create({ baseURL: base, timeout: 2000 });
    attachHttpLogging(client, rec.logger, buildSanitizer(keys, 4096), keys);
  });

  describe('correlation forwarding', () => {
    it('should forward the id from the AsyncLocalStorage context as X-Correlation-ID', async () => {
      await runWithCorrelation(CORRELATION_ID, () => client.get('/ok'));

      expect(seen[0]?.headers['x-correlation-id']).toBe(CORRELATION_ID);
    });

    it('should keep the id across an await inside the context', async () => {
      await runWithCorrelation(CORRELATION_ID, async () => {
        await new Promise((r) => setTimeout(r, 5));
        await client.get('/ok');
      });

      expect(seen[0]?.headers['x-correlation-id']).toBe(CORRELATION_ID);
    });

    it('should inject nothing, and mint nothing, when there is no correlation context', async () => {
      await client.get('/ok');

      expect(seen[0]?.headers['x-correlation-id']).toBeUndefined();
    });

    it('should not repeat correlationId in the log entry (the pino mixin adds it)', async () => {
      await runWithCorrelation(CORRELATION_ID, () => client.get('/ok'));

      for (const { entry } of rec.lines) {
        expect(entry).not.toHaveProperty('correlationId');
      }
    });
  });

  describe('one line per call (ADR-0032)', () => {
    it('should write exactly one info line on success with every field and both bodies', async () => {
      await client.post('/ok?page=2', { orderId: 'o-1' });

      expect(rec.lines).toHaveLength(1);
      const [line] = rec.lines;
      expect(line?.level).toBe('log');
      expect(line?.entry).toEqual({
        message: 'Outgoing request',
        direction: 'outgoing',
        method: 'POST',
        url: `${base}/ok?page=2`,
        status: 200,
        durationMs: expect.any(Number) as number,
        requestBody: { orderId: 'o-1' },
        responseBody: { ok: true, token: '[Redacted]' },
      });
      expect(line?.entry['durationMs'] as number).toBeGreaterThanOrEqual(0);
    });

    it('should not write a separate Outgoing response line, and use no retired keys', async () => {
      await client.get('/ok');
      await client.get('/missing').catch(() => undefined);

      expect(rec.lines.map((l) => l.entry['message'])).not.toContain('Outgoing response');
      for (const { entry } of rec.lines) {
        expect(entry).not.toHaveProperty('body');
        expect(entry).not.toHaveProperty('statusCode');
      }
    });

    it('should leave requestBody undefined on a GET and still carry responseBody', async () => {
      await client.get('/ok');

      expect(rec.lines[0]?.entry['requestBody']).toBeUndefined();
      expect(rec.lines[0]?.entry['responseBody']).toEqual({ ok: true, token: '[Redacted]' });
    });

    it('should mask sensitive query values in the logged url but still send them', async () => {
      await client.get('/ok', { params: { code: 'abc123', q: 'shoes' } });

      const url = String(rec.lines[0]?.entry['url']);
      expect(url).toContain('code=[Redacted]');
      expect(url).toContain('q=shoes');
      expect(url).not.toContain('abc123');
      expect(seen[0]?.url).toBe('/ok?code=abc123&q=shoes');
    });

    it('should mask secrets in the request body and the response body of the one line', async () => {
      await client.post('/ok', { orderId: 'o-1', password: 'hunter2', nested: { clientSecret: 's3cr3t' } });

      const text = JSON.stringify(rec.lines);
      expect(text).not.toContain('hunter2');
      expect(text).not.toContain('s3cr3t');
      expect(text).not.toContain('resp-secret');
      expect(rec.lines[0]?.entry['requestBody']).toEqual({ orderId: 'o-1', password: '[Redacted]', nested: { clientSecret: '[Redacted]' } });
      expect(rec.lines[0]?.entry['responseBody']).toEqual({ ok: true, token: '[Redacted]' });
    });

    it('should clamp an oversized body with the shared sanitiser', async () => {
      const small = axios.create({ baseURL: base });
      attachHttpLogging(small, rec.logger, buildSanitizer(keys, 64), keys);

      await small.post('/ok', { blob: 'x'.repeat(500) });

      expect(rec.lines[0]?.entry['requestBody']).toMatchObject({ _truncated: true });
    });

    it('should never log request or response headers, so Authorization and cookies stay out', async () => {
      await client.get('/ok', { headers: { Authorization: 'Bearer top-token', Cookie: 'sid=abc' } });

      const text = JSON.stringify(rec.lines);
      expect(text).not.toContain('top-token');
      expect(text).not.toContain('sid=abc');
      expect(text).not.toContain('top-secret');
      expect(text.toLowerCase()).not.toContain('authorization');
      expect(text.toLowerCase()).not.toContain('set-cookie');
      // The credential itself still reaches the downstream service.
      expect(seen[0]?.headers['authorization']).toBe('Bearer top-token');
    });

    it('should not choke on a body that cannot be serialised', async () => {
      const result = await client.post('/ok', { total: Money.of('1', 'USD') }, { transformRequest: [() => '{}'] });

      expect(result.status).toBe(200);
      expect(rec.lines).toHaveLength(1);
    });

    it('should log a 4xx that validateStatus lets through as a failed call at warn, from the success interceptor', async () => {
      const lenient = axios.create({ baseURL: base, validateStatus: () => true });
      attachHttpLogging(lenient, rec.logger, buildSanitizer(keys, 4096), keys);

      const res = await lenient.get('/missing');

      expect(res.status).toBe(404);
      expect(rec.lines).toHaveLength(1);
      expect(rec.lines[0]?.level).toBe('warn');
      expect(rec.lines[0]?.entry).toMatchObject({ message: 'Outgoing request failed', status: 404, context: { code: 'ERR_BAD_REQUEST' } });
    });
  });

  describe('failure path', () => {
    it('should write one warn line for a downstream 404 with context, both bodies and status, then rethrow the original error', async () => {
      const failure = await client.post('/missing', { password: 'hunter2' }).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(AxiosError);
      expect((failure as AxiosError).response?.status).toBe(404);
      expect(rec.lines).toHaveLength(1);
      expect(rec.lines[0]?.level).toBe('warn');
      expect(rec.lines[0]?.entry).toMatchObject({
        message: 'Outgoing request failed',
        direction: 'outgoing',
        method: 'POST',
        status: 404,
        context: { error: expect.stringContaining('404') as string, code: 'ERR_BAD_REQUEST' },
        requestBody: { password: '[Redacted]' },
        responseBody: { error: 'nope', token: '[Redacted]' },
      });
      expect(typeof rec.lines[0]?.entry['durationMs']).toBe('number');
    });

    it('should log a 5xx at error level', async () => {
      const boom = axios.create({ baseURL: base, timeout: 2000 });
      attachHttpLogging(boom, rec.logger, buildSanitizer(keys, 4096), keys);

      await boom.get('/fivehundred').catch(() => undefined);

      expect(rec.lines).toHaveLength(1);
      expect(rec.lines[0]?.level).toBe('error');
      expect(rec.lines[0]?.entry).toMatchObject({ message: 'Outgoing request failed', status: 500, context: { code: 'ERR_BAD_RESPONSE' } });
    });

    it('should log a timeout (no response) at error level, status absent, both body keys present, and rethrow it', async () => {
      const failure = await client.post('/slow', { password: 'hunter2' }, { timeout: 50 }).catch((e: unknown) => e);

      expect((failure as AxiosError).code).toBe('ECONNABORTED');
      expect(rec.lines).toHaveLength(1);
      expect(rec.lines[0]?.level).toBe('error');
      const entry = rec.lines[0]?.entry ?? {};
      expect(entry).toMatchObject({ message: 'Outgoing request failed', context: { code: 'ECONNABORTED' }, requestBody: { password: '[Redacted]' } });
      expect(entry['status']).toBeUndefined();
      expect('responseBody' in entry).toBe(true);
      expect(entry['responseBody']).toBeUndefined();
    });

    it('should log a refused connection at error level with no status, and rethrow', async () => {
      const dead = axios.create({ baseURL: 'http://127.0.0.1:1', timeout: 500 });
      attachHttpLogging(dead, rec.logger, buildSanitizer(keys, 4096), keys);

      await expect(dead.get('/x')).rejects.toBeInstanceOf(AxiosError);

      expect(rec.lines).toHaveLength(1);
      expect(rec.lines[0]?.level).toBe('error');
      expect(rec.lines[0]?.entry['status']).toBeUndefined();
      expect(rec.lines[0]?.entry).toMatchObject({ message: 'Outgoing request failed', context: { code: expect.any(String) as string } });
    });

    it('should hand back the original error object, not a wrapper', async () => {
      const failure = (await client.get('/missing').catch((e: unknown) => e)) as AxiosError;

      expect(failure.isAxiosError).toBe(true);
      expect(failure.config?.url).toBe('/missing');
    });
  });

  describe('a broken logger never changes the call', () => {
    const boom = (): never => {
      throw new Error('sink closed');
    };
    const throwing: LoggerService = { log: boom, warn: boom, error: boom };

    it('should still return the response and forward the header when the logger throws on success', async () => {
      const c = axios.create({ baseURL: base });
      attachHttpLogging(c, throwing, buildSanitizer(keys, 4096), keys);

      const res = await runWithCorrelation(CORRELATION_ID, () => c.get('/ok'));

      expect(res.status).toBe(200);
      expect(res.data).toMatchObject({ ok: true });
    });

    it('should still reject with the original error when the logger throws on failure', async () => {
      const c = axios.create({ baseURL: base });
      attachHttpLogging(c, throwing, buildSanitizer(keys, 4096), keys);

      const failure = (await c.get('/missing').catch((e: unknown) => e)) as AxiosError;

      expect(failure.response?.status).toBe(404);
    });

    it('should still send the correlation header even when the logger throws first', async () => {
      const c = axios.create({ baseURL: base });
      attachHttpLogging(c, throwing, buildSanitizer(keys, 4096), keys);

      await runWithCorrelation(CORRELATION_ID, () => c.get('/ok'));

      expect(seen[0]?.headers['x-correlation-id']).toBe(CORRELATION_ID);
    });
  });
});

describe('HttpLoggingModule (Nest wiring)', () => {
  let server: Server;
  let base: string;
  const seen: Seen[] = [];

  beforeAll(async () => {
    ({ server, base } = await startServer(seen));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    seen.length = 0;
  });

  async function build(options: Parameters<typeof HttpLoggingModule.register>[0]): Promise<{ http: HttpService; lines: Recorded }> {
    const { logger, lines } = recordingLogger();

    @Injectable()
    class Consumer {
      constructor(readonly http: HttpService) {}
    }

    @Module({ imports: [HttpLoggingModule.register(options)], providers: [Consumer], exports: [Consumer] })
    class FeatureModule {}

    // LoggerModule is global in production, so the logger is visible to every feature module.
    @Global()
    @Module({ providers: [{ provide: Logger, useValue: logger }], exports: [Logger] })
    class GlobalLoggerModule {}

    @Controller('noop')
    class NoopController {
      @Get()
      noop(): string {
        return 'ok';
      }
    }

    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true, load: [() => ({})] }), GlobalLoggerModule, FeatureModule],
      controllers: [NoopController],
    }).compile();
    await moduleRef.init();
    return { http: moduleRef.get(Consumer).http, lines };
  }

  it('should apply the 10 s default timeout, configurable by option', async () => {
    const dflt = await build({ baseURL: base });
    const custom = await build({ baseURL: base, timeout: 1234 });

    expect(DEFAULT_OUTGOING_TIMEOUT_MS).toBe(10_000);
    expect(dflt.http.axiosRef.defaults.timeout).toBe(10_000);
    expect(custom.http.axiosRef.defaults.timeout).toBe(1234);
  });

  it('should be a drop-in for HttpModule: HttpService calls forward the id and log through the injected logger', async () => {
    const { http, lines } = await build({ baseURL: base });

    const res = await runWithCorrelation(CORRELATION_ID, () => firstValueFrom(http.get('/ok')));

    expect(res.status).toBe(200);
    expect(seen[0]?.headers['x-correlation-id']).toBe(CORRELATION_ID);
    expect(lines.map((l) => l.entry['message'])).toEqual(['Outgoing request']);
  });
});
