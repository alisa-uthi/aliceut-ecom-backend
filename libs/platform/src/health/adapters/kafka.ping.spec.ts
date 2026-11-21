import { KafkaPing } from './kafka.ping';

const connect = jest.fn();
const disconnect = jest.fn();
const describeCluster = jest.fn();
const listTopics = jest.fn();
const admin = jest.fn();
const kafkaCtor = jest.fn();

jest.mock('kafkajs', () => ({
  logLevel: { NOTHING: 0 },
  Kafka: function Kafka(config: unknown): { admin: typeof admin } {
    kafkaCtor(config);
    return { admin };
  },
}));

beforeEach(() => {
  jest.clearAllMocks();
  connect.mockResolvedValue(undefined);
  disconnect.mockResolvedValue(undefined);
  describeCluster.mockResolvedValue({ brokers: [] });
  admin.mockImplementation(() => ({ connect, disconnect, describeCluster, listTopics }));
});

describe('KafkaPing (C5c)', () => {
  it('should use describeCluster, not listTopics', async () => {
    await new KafkaPing('b:1', 100, 'c').ping();

    expect(describeCluster).toHaveBeenCalledTimes(1);
    expect(listTopics).not.toHaveBeenCalled();
  });

  it('should share one connect among concurrent pings', async () => {
    const ping = new KafkaPing('b:1', 100, 'c');

    await Promise.all([ping.ping(), ping.ping(), ping.ping()]);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(kafkaCtor).toHaveBeenCalledTimes(1);
    expect(describeCluster).toHaveBeenCalledTimes(3);
  });

  it('should connect only once across sequential pings', async () => {
    const ping = new KafkaPing('b:1', 100, 'c');

    await ping.ping();
    await ping.ping();

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('should reset after a failed connect so the next ping reconnects', async () => {
    connect.mockRejectedValueOnce(new Error('refused'));
    const ping = new KafkaPing('b:1', 100, 'c');

    await expect(ping.ping()).rejects.toThrow('refused');
    await expect(ping.ping()).resolves.toBeUndefined();

    expect(connect).toHaveBeenCalledTimes(2);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('should drop the connection when a ping on a healthy connection fails', async () => {
    const ping = new KafkaPing('b:1', 100, 'c');
    await ping.ping();
    describeCluster.mockRejectedValueOnce(new Error('broker gone'));

    await expect(ping.ping()).rejects.toThrow('broker gone');
    await ping.ping();

    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('should not let a late failure of an old connect tear down a newer healthy one', async () => {
    let rejectFirst: (error: Error) => void = () => undefined;
    connect.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    const ping = new KafkaPing('b:1', 100, 'c');
    const first = ping.ping().catch(() => undefined);
    await Promise.resolve();
    await ping.close(); // the owner is replaced: a fresh connect is allowed
    await ping.ping();
    const disconnectsBefore = disconnect.mock.calls.length;

    rejectFirst(new Error('late'));
    await first;

    expect(disconnect.mock.calls.length).toBe(disconnectsBefore); // the old failure did not reset the new connection
    await expect(ping.ping()).resolves.toBeUndefined();
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('should bound connection and request by the probe timeout and never retry', async () => {
    await new KafkaPing('a:1, b:2', 750, 'client').ping();

    expect(kafkaCtor).toHaveBeenCalledWith(
      expect.objectContaining({ brokers: ['a:1', 'b:2'], connectionTimeout: 750, requestTimeout: 750, retry: { retries: 0 }, clientId: 'client' }),
    );
  });
});
