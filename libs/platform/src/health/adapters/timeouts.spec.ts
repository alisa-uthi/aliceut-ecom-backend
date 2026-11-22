import { PostgresPing } from './postgres.ping';
import { RedisPing } from './redis.ping';

const poolCtor = jest.fn();
const query = jest.fn();
const end = jest.fn();
const redisCtor = jest.fn();

jest.mock('pg', () => ({
  Pool: function Pool(options: unknown): { query: typeof query; end: typeof end; on: () => void } {
    poolCtor(options);
    return { query, end, on: (): void => undefined };
  },
}));

jest.mock('ioredis', () => ({
  __esModule: true,
  default: function Redis(...args: unknown[]): { ping: () => Promise<string>; on: () => void; disconnect: () => void } {
    redisCtor(...args);
    return { ping: () => Promise.resolve('PONG'), on: (): void => undefined, disconnect: (): void => undefined };
  },
}));

beforeEach(() => {
  jest.clearAllMocks();
  query.mockResolvedValue({ rows: [] });
  end.mockResolvedValue(undefined);
});

describe('PostgresPing timeouts (C5b)', () => {
  it('should set the client query_timeout and the server statement_timeout to the probe timeout', async () => {
    await new PostgresPing('postgres://x', 1500).ping();

    expect(poolCtor).toHaveBeenCalledWith(
      expect.objectContaining({ max: 1, connectionTimeoutMillis: 1500, query_timeout: 1500, statement_timeout: 1500 }),
    );
  });
});

describe('RedisPing timeouts (C5b)', () => {
  it('should pass the probe timeout as the ioredis commandTimeout, for url and host targets', async () => {
    await new RedisPing({ url: 'redis://r:6379', commandTimeoutMs: 900 }).ping();
    await new RedisPing({ host: 'r', port: 6379, commandTimeoutMs: 900 }).ping();

    expect(redisCtor.mock.calls[0]?.[1]).toMatchObject({ commandTimeout: 900 });
    expect(redisCtor.mock.calls[1]?.[0]).toMatchObject({ commandTimeout: 900 });
  });

  it('should not set a commandTimeout when none was given', async () => {
    await new RedisPing({ host: 'r', port: 6379 }).ping();

    expect(redisCtor.mock.calls[0]?.[0]).not.toHaveProperty('commandTimeout');
  });
});
