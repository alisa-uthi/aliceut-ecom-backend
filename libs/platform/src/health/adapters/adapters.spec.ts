import { createServer, type Server } from 'node:net';

import { PingProbe } from '../ping.probe';
import { elasticsearchPing, joinUrl, minioPing, normaliseMinioEndpoint, schemaRegistryPing, type FetchFn } from './http-ping';
import { TcpPing } from './tcp.ping';

const signal = (): AbortSignal => new AbortController().signal;

function fetchReturning(status: number, body?: unknown): { fn: FetchFn; calls: string[] } {
  const calls: string[] = [];
  const fn: FetchFn = (url) => {
    calls.push(url);
    return Promise.resolve({ status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) });
  };
  return { fn, calls };
}

describe('http pings', () => {
  describe('joinUrl and normaliseMinioEndpoint', () => {
    it('should join without doubling the slash', () => {
      expect(joinUrl('http://es:9200/', '/_cluster/health')).toBe('http://es:9200/_cluster/health');
    });

    it('should accept a bare host (api env table) or a URL (compose) and default the port', () => {
      expect(normaliseMinioEndpoint('localhost')).toBe('http://localhost:9000');
      expect(normaliseMinioEndpoint('http://minio:9000')).toBe('http://minio:9000');
      expect(normaliseMinioEndpoint('http://minio')).toBe('http://minio:9000');
    });
  });

  describe('elasticsearch', () => {
    it.each(['green', 'yellow'])('should be up on cluster status %s', async (status) => {
      const { fn, calls } = fetchReturning(200, { status });

      await expect(elasticsearchPing('http://es:9200', fn).ping(signal())).resolves.toBeUndefined();

      expect(calls).toEqual(['http://es:9200/_cluster/health']);
    });

    it('should be down on a red cluster, and on a non-2xx status', async () => {
      await expect(elasticsearchPing('http://es:9200', fetchReturning(200, { status: 'red' }).fn).ping(signal())).rejects.toThrow(
        'unhealthy response',
      );
      await expect(elasticsearchPing('http://es:9200', fetchReturning(503).fn).ping(signal())).rejects.toThrow('HTTP status 503');
    });
  });

  describe('schema registry and minio', () => {
    it('should call GET /subjects and GET /minio/health/live', async () => {
      const registry = fetchReturning(200);
      const minio = fetchReturning(200);

      await schemaRegistryPing('http://schema-registry:8081', registry.fn).ping(signal());
      await minioPing('http://minio:9000', minio.fn).ping(signal());

      expect(registry.calls).toEqual(['http://schema-registry:8081/subjects']);
      expect(minio.calls).toEqual(['http://minio:9000/minio/health/live']);
    });

    it('should not echo the URL in the failure, only the status', async () => {
      const ping = schemaRegistryPing('http://user:pw@schema-registry:8081', fetchReturning(500).fn);

      await expect(ping.ping(signal())).rejects.toThrow(/^unexpected HTTP status 500$/);
    });
  });
});

describe('TcpPing', () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    server = createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    port = typeof address === 'object' && address ? address.port : 0;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('should resolve when something accepts the connection', async () => {
    await expect(new TcpPing('127.0.0.1', port).ping(signal())).resolves.toBeUndefined();
  });

  it('should reject with a system error code when nothing listens', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const address = closed.address();
    const freePort = typeof address === 'object' && address ? address.port : 0;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    await expect(new TcpPing('127.0.0.1', freePort).ping(signal())).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('should reject when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(new TcpPing('127.0.0.1', port).ping(controller.signal)).rejects.toThrow('aborted');
  });
});

describe('HttpPing response body (C5d)', () => {
  it('should cancel an unread body on success and on a non-2xx status', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const ok: FetchFn = () => Promise.resolve({ status: 200, ok: true, body: { cancel } });
    const bad: FetchFn = () => Promise.resolve({ status: 503, ok: false, body: { cancel } });

    await schemaRegistryPing('http://r:8081', ok).ping(signal());
    await expect(schemaRegistryPing('http://r:8081', bad).ping(signal())).rejects.toThrow('503');

    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it('should not cancel a body it already read as JSON', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const fn: FetchFn = () =>
      Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve({ status: 'green' }), body: { cancel } });

    await elasticsearchPing('http://es:9200', fn).ping(signal());

    expect(cancel).not.toHaveBeenCalled();
  });

  it('should survive a body whose cancel() rejects, and a response with no body', async () => {
    const throwing: FetchFn = () =>
      Promise.resolve({ status: 200, ok: true, body: { cancel: () => Promise.reject(new Error('already locked')) } });
    const none: FetchFn = () => Promise.resolve({ status: 200, ok: true, body: null });

    await expect(schemaRegistryPing('http://r:8081', throwing).ping(signal())).resolves.toBeUndefined();
    await expect(schemaRegistryPing('http://r:8081', none).ping(signal())).resolves.toBeUndefined();
  });
});

describe('PingProbe', () => {
  it('should be up when the port resolves, throw when it rejects, and close the port', async () => {
    const close = jest.fn().mockResolvedValue(undefined);
    const ping = jest.fn<Promise<void>, [AbortSignal]>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('down'));
    const probe = new PingProbe('redis', true, { ping, close });

    await expect(probe.check(signal())).resolves.toBeUndefined();
    await expect(probe.check(signal())).rejects.toThrow('down');
    await probe.close();

    expect(probe).toMatchObject({ name: 'redis', fatal: true });
    expect(close).toHaveBeenCalledTimes(1);
  });
});
