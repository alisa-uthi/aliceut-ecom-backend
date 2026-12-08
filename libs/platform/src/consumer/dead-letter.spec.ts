import { KafkaDeadLetterSink, type DeadLetter } from './dead-letter';
import type { EventPublisher } from '../relay/event-publisher.port';


type Published = Parameters<EventPublisher['publish']>[0];

function build() {
  const published: Published[] = [];
  const publisher: EventPublisher = {
    publish: (record: Published) => {
      published.push(record);
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
  };
  return { sink: new KafkaDeadLetterSink(publisher), published };
}

const letter: DeadLetter = {
  group: 'search.offer-changed',
  sourceTopic: 'offer.changed',
  partition: 3,
  offset: '42',
  key: Buffer.from('offer-1'),
  value: Buffer.from([0, 1, 2, 255]),
  reason: 'NON_RETRYABLE',
  error: 'bad payload',
  attempts: 2,
};

describe('KafkaDeadLetterSink', () => {
  it('should publish the original bytes to the group dlq topic keyed by the source key', async () => {
    const { sink, published } = build();
    await sink.send(letter);

    expect(published).toHaveLength(1);
    expect(published[0]?.topic).toBe('search.offer-changed.dlq');
    expect(published[0]?.key).toBe('offer-1');
    expect(published[0]?.value).toEqual(letter.value);
  });

  it('should use an empty key when the source key is null', async () => {
    const { sink, published } = build();
    await sink.send({ ...letter, key: null });
    expect(published[0]?.key).toBe('');
  });

  it('should send an empty buffer when the source value is null', async () => {
    const { sink, published } = build();
    await sink.send({ ...letter, value: null, reason: 'EMPTY_MESSAGE' });
    expect(published[0]?.value).toEqual(Buffer.alloc(0));
  });

  it('should carry the failure context in headers', async () => {
    const { sink, published } = build();
    await sink.send(letter);
    expect(published[0]?.headers).toEqual({
      'x-dlq-reason': 'NON_RETRYABLE',
      'x-dlq-error': 'bad payload',
      'x-consumer-group': 'search.offer-changed',
      'x-source-topic': 'offer.changed',
      'x-source-partition': '3',
      'x-source-offset': '42',
      'x-attempts': '2',
    });
  });

  it('should redact hosts, URLs and connection details from the error header', async () => {
    const { sink, published } = build();
    await sink.send({
      ...letter,
      error: 'Elasticsearch POST update failed with HTTP 400: connect to http://user:pw@es-prod:9200/products from 10.0.0.7 user=app',
    });
    const header = published[0]?.headers?.['x-dlq-error'] ?? '';
    expect(header).toContain('HTTP 400');
    expect(header).not.toMatch(/es-prod|user:pw|10\.0\.0\.7|9200|http:\/\//);
  });

  it('should truncate an error header longer than 500 characters', async () => {
    const { sink, published } = build();
    await sink.send({ ...letter, error: 'e'.repeat(800) });
    expect(published[0]?.headers?.['x-dlq-error']).toHaveLength(500);
  });
});
