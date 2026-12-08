import { KafkajsEventPublisher } from './kafkajs-event-publisher';

const connect = jest.fn();
const disconnect = jest.fn();
const send = jest.fn();
const producer = jest.fn();
const kafkaCtor = jest.fn();

jest.mock('kafkajs', () => ({
  logLevel: { NOTHING: 0 },
  Kafka: function Kafka(config: unknown): { producer: typeof producer } {
    kafkaCtor(config);
    return { producer };
  },
}));

beforeEach(() => {
  jest.clearAllMocks();
  connect.mockResolvedValue(undefined);
  disconnect.mockResolvedValue(undefined);
  send.mockResolvedValue([]);
  producer.mockReturnValue({ connect, disconnect, send });
});

describe('KafkajsEventPublisher', () => {
  it('should split the broker list and open an idempotent producer that never creates topics', () => {
    KafkajsEventPublisher.fromBrokerList('a:1, b:2', 'aliceut-workers');

    expect(kafkaCtor).toHaveBeenCalledWith(expect.objectContaining({ brokers: ['a:1', 'b:2'], clientId: 'aliceut-workers' }));
    expect(producer).toHaveBeenCalledWith({ idempotent: true, allowAutoTopicCreation: false });
  });

  it('should connect lazily, once, and send with acks from all in-sync replicas', async () => {
    const publisher = new KafkajsEventPublisher(['a:1'], 'c');
    expect(connect).not.toHaveBeenCalled();

    await publisher.publish({ topic: 't', key: 'k', value: Buffer.from('v') });
    await publisher.publish({ topic: 't', key: 'k2', value: Buffer.from('v2') });

    expect(connect).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith({ topic: 't', acks: -1, messages: [{ key: 'k2', value: Buffer.from('v2') }] });
  });

  it('should forward message headers when given and add none otherwise', async () => {
    const publisher = new KafkajsEventPublisher(['a:1'], 'c');
    await publisher.publish({ topic: 't', key: 'k', value: Buffer.from('v'), headers: { 'x-dlq-reason': 'NON_RETRYABLE' } });
    expect(send).toHaveBeenLastCalledWith({
      topic: 't',
      acks: -1,
      messages: [{ key: 'k', value: Buffer.from('v'), headers: { 'x-dlq-reason': 'NON_RETRYABLE' } }],
    });
  });

  it('should reconnect on the next publish after a failed connect', async () => {
    connect.mockRejectedValueOnce(new Error('broker down'));
    const publisher = new KafkajsEventPublisher(['a:1'], 'c');

    await expect(publisher.publish({ topic: 't', key: 'k', value: Buffer.from('v') })).rejects.toThrow('broker down');
    await expect(publisher.publish({ topic: 't', key: 'k', value: Buffer.from('v') })).resolves.toBeUndefined();

    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('should disconnect on close only when it ever connected', async () => {
    const idle = new KafkajsEventPublisher(['a:1'], 'c');
    await idle.close();
    expect(disconnect).not.toHaveBeenCalled();

    const used = new KafkajsEventPublisher(['a:1'], 'c');
    await used.publish({ topic: 't', key: 'k', value: Buffer.from('v') });
    await used.close();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
