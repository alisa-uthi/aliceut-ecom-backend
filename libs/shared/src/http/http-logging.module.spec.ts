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

type Recorded = Array<{ level: 'log' | 'error'; entry: Record<string, unknown> }>;

function recordingLogger(): { logger: LoggerService; lines: Recorded } {
  const lines: Recorded = [];
  const logger: LoggerService = {
    log: (m: unknown) => void lines.push({ level: 'log', entry: m as Record<string, unknown> }),
    error: (m: unknown) => void lines.push({ level: 'error', entry: m as Record<string, unknown> }),
    warn: () => undefined,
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

  describe('request and response logging', () => {
    it('should log the outgoing request and response with direction, method, url, status and durationMs', async () => {
      await client.get('/ok?page=2');

      expect(rec.lines.map((l) => l.entry['message'])).toEqual(['Outgoing request', 'Outgoing response']);
      expect(rec.lines[0]?.entry).toMatchObject({ direction: 'outgoing', method: 'GET', url: `${base}/ok?page=2` });
      expect(rec.lines[1]?.entry).toMatchObject({ direction: 'outgoing', method: 'GET', status: 200, url: `${base}/ok?page=2` });
      expect(typeof rec.lines[1]?.entry['durationMs']).toBe('number');
      expect(rec.lines[1]?.entry['durationMs'] as number).toBeGreaterThanOrEqual(0);
    });

    it('should mask sensitive query values in the logged url but still send them', async () => {
      await client.get('/ok', { params: { code: 'abc123', q: 'shoes' } });

      const url = String(rec.lines[0]?.entry['url']);
      expect(url).toContain('code=[Redacted]');
      expect(url).toContain('q=shoes');
      expect(url).not.toContain('abc123');
      expect(seen[0]?.url).toBe('/ok?code=abc123&q=shoes');
    });

    it('should mask secrets in the outgoing request body and the response body', async () => {
      await client.post('/ok', { orderId: 'o-1', password: 'hunter2', nested: { clientSecret: 's3cr3t' } });

      const text = JSON.stringify(rec.lines);
      expect(text).not.toContain('hunter2');
      expect(text).not.toContain('s3cr3t');
      expect(text).not.toContain('resp-secret');
      expect(rec.lines[0]?.entry['body']).toEqual({ orderId: 'o-1', password: '[Redacted]', nested: { clientSecret: '[Redacted]' } });
      expect(rec.lines[1]?.entry['body']).toEqual({ ok: true, token: '[Redacted]' });
    });

    it('should clamp an oversized body with the shared sanitiser', async () => {
      const small = axios.create({ baseURL: base });
      attachHttpLogging(small, rec.logger, buildSanitizer(keys, 64), keys);

      await small.post('/ok', { blob: 'x'.repeat(500) });

      expect(rec.lines[0]?.entry['body']).toMatchObject({ _truncated: true });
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
      expect(rec.lines[0]?.entry['body']).toEqual({ _unserializable: true });
    });
  });

  describe('failure path', () => {
    it('should log a downstream 404 as a failure with status, context and sanitised bodies, then rethrow the original error', async () => {
      const failure = await client.post('/missing', { password: 'hunter2' }).catch((e: unknown) => e);

      expect(failure).toBeInstanceOf(AxiosError);
      expect((failure as AxiosError).response?.status).toBe(404);
      const line = rec.lines.find((l) => l.level === 'error');
      expect(line?.entry).toMatchObject({
        message: 'Outgoing request failed',
        direction: 'outgoing',
        method: 'POST',
        status: 404,
        context: { error: expect.stringContaining('404') as string, code: 'ERR_BAD_REQUEST' },
        requestBody: { password: '[Redacted]' },
        responseBody: { error: 'nope', token: '[Redacted]' },
      });
      expect(typeof line?.entry['durationMs']).toBe('number');
    });

    it('should log a timeout (no response) as a failure and rethrow it', async () => {
      const failure = await client.get('/slow', { timeout: 50 }).catch((e: unknown) => e);

      expect((failure as AxiosError).code).toBe('ECONNABORTED');
      const line = rec.lines.find((l) => l.level === 'error');
      expect(line?.entry).toMatchObject({ message: 'Outgoing request failed', context: { code: 'ECONNABORTED' } });
      expect(line?.entry['status']).toBeUndefined();
    });

    it('should log a connection failure with no config url problems and rethrow', async () => {
      const dead = axios.create({ baseURL: 'http://127.0.0.1:1', timeout: 500 });
      attachHttpLogging(dead, rec.logger, buildSanitizer(keys, 4096), keys);

      await expect(dead.get('/x')).rejects.toBeInstanceOf(AxiosError);

      expect(rec.lines.some((l) => l.level === 'error')).toBe(true);
    });

    it('should hand back the original error object, not a wrapper', async () => {
      const failure = (await client.get('/missing').catch((e: unknown) => e)) as AxiosError;

      expect(failure.isAxiosError).toBe(true);
      expect(failure.config?.url).toBe('/missing');
    });
  });

  describe('a broken logger never changes the call', () => {
    const throwing: LoggerService = {
      log: () => {
        throw new Error('sink closed');
      },
      error: () => {
        throw new Error('sink closed');
      },
      warn: () => undefined,
    };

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
    expect(lines.map((l) => l.entry['message'])).toEqual(['Outgoing request', 'Outgoing response']);
  });
});
