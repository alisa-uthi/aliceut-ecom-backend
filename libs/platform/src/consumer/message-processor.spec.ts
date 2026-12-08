import { Logger } from '@nestjs/common';

import type { EventEnvelope } from '@lib/contracts';

import type { DeadLetter, DeadLetterSink } from './dead-letter';
import type { EnvelopeDecoder } from './envelope-decoder';
import { MessageProcessor, type RawMessage } from './message-processor';
import type { IProcessedEventStore, ProcessedEventKey } from '../idempotency/processed-event.types';

const EVENT_ID = '0192b3c4-0000-7000-8000-0000000000aa';
const GROUP = 'search.offer-changed';
const message: RawMessage = { topic: 'offer.changed', partition: 0, offset: '7', key: Buffer.from('k'), value: Buffer.from('avro-bytes') };
const envelope = { event_id: EVENT_ID, event_type: 'offer.changed', event_version: 1, occurred_at: 'x', correlation_id: 'y', payload: {} } as EventEnvelope;

class MemoryStore implements IProcessedEventStore {
  readonly rows = new Set<string>();
  has(key: ProcessedEventKey): Promise<boolean> {
    return Promise.resolve(this.rows.has(`${key.consumerGroup}/${key.eventId}`));
  }
  markProcessed(key: ProcessedEventKey): Promise<void> {
    this.rows.add(`${key.consumerGroup}/${key.eventId}`);
    return Promise.resolve();
  }
}

class RecordingSink implements DeadLetterSink {
  readonly letters: DeadLetter[] = [];
  failWith: Error | undefined;
  send(letter: DeadLetter): Promise<void> {
    if (this.failWith !== undefined) {
      return Promise.reject(this.failWith);
    }
    this.letters.push(letter);
    return Promise.resolve();
  }
}

const retryable = (text = 'es down'): Error => Object.assign(new Error(text), { retryable: true });
const fatal = (text = 'bad payload'): Error => Object.assign(new Error(text), { retryable: false });
const noop = (): Promise<void> => Promise.resolve();

function build(handle: (event: EventEnvelope) => Promise<void>, decoder?: EnvelopeDecoder, storeOverride?: IProcessedEventStore) {
  const store = new MemoryStore();
  const sink = new RecordingSink();
  const sleeps: number[] = [];
  let clock = 0;
  const processor = new MessageProcessor({
    group: GROUP,
    decoder: decoder ?? { decode: () => Promise.resolve(envelope) },
    store: storeOverride ?? store,
    handle,
    deadLetter: sink,
    settings: { retryBaseMs: 100, retryMaxMs: 1000, retryWindowMs: 5000 },
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
  });
  const heartbeat = jest.fn(noop);
  return { processor, store, sink, sleeps, heartbeat };
}

describe('MessageProcessor', () => {
  it('should never sleep past the retry window and then dead-letter with RETRY_WINDOW_EXHAUSTED', async () => {
    const { processor, sink, sleeps } = build(() => Promise.reject(retryable()));

    await expect(processor.process(message, noop)).resolves.toBe('DEAD_LETTERED');

    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(5000);
    expect(sleeps.every((ms) => ms <= 1000)).toBe(true);
    expect(sink.letters).toHaveLength(1);
    expect(sink.letters[0]?.reason).toBe('RETRY_WINDOW_EXHAUSTED');
  });

  it('should run the side effect once and record the event as processed', async () => {
    const handle = jest.fn(noop);
    const { processor, store, sink } = build(handle);

    await expect(processor.process(message, noop)).resolves.toBe('PROCESSED');
    expect(handle).toHaveBeenCalledTimes(1);
    expect(store.rows).toEqual(new Set([`${GROUP}/${EVENT_ID}`]));
    expect(sink.letters).toEqual([]);
  });

  it('should skip an event it has already processed', async () => {
    const handle = jest.fn(noop);
    const { processor, store } = build(handle);
    store.rows.add(`${GROUP}/${EVENT_ID}`);

    await expect(processor.process(message, noop)).resolves.toBe('DUPLICATE');
    expect(handle).not.toHaveBeenCalled();
  });

  it('should dead-letter a non-retryable failure at once and write no dedupe row', async () => {
    const handle = jest.fn(() => Promise.reject(fatal()));
    const { processor, store, sink } = build(handle);

    await expect(processor.process(message, noop)).resolves.toBe('DEAD_LETTERED');
    expect(handle).toHaveBeenCalledTimes(1);
    expect(store.rows.size).toBe(0);
    expect(sink.letters).toEqual([
      expect.objectContaining({ group: GROUP, sourceTopic: 'offer.changed', partition: 0, offset: '7', reason: 'NON_RETRYABLE', error: 'bad payload', attempts: 1 }),
    ]);
    expect(sink.letters[0]?.value).toEqual(message.value);
  });

  it('should retry a retryable failure with growing backoff, heartbeating each time, then succeed', async () => {
    let calls = 0;
    const handle = jest.fn(() => {
      calls += 1;
      return calls <= 2 ? Promise.reject(retryable()) : Promise.resolve();
    });
    const { processor, sink, sleeps, heartbeat } = build(handle);

    await expect(processor.process(message, heartbeat)).resolves.toBe('PROCESSED');
    expect(handle).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([100, 200]);
    expect(heartbeat).toHaveBeenCalledTimes(2);
    expect(sink.letters).toEqual([]);
  });

  it('should dead-letter once the retry window is spent', async () => {
    const handle = jest.fn(() => Promise.reject(retryable('still down')));
    const { processor, sink } = build(handle);

    await expect(processor.process(message, noop)).resolves.toBe('DEAD_LETTERED');
    expect(sink.letters).toEqual([expect.objectContaining({ reason: 'RETRY_WINDOW_EXHAUSTED', error: 'still down' })]);
    expect(handle.mock.calls.length).toBeGreaterThan(2);
  });

  describe('logging', () => {
    const SECRET = 'response body {"reason":"index [products] on es-prod:9200 user=app"}';
    const esError = (retry: boolean): Error => Object.assign(new Error(`Elasticsearch POST update failed: ${SECRET}`), { name: 'SearchIndexingError', retryable: retry, status: 400 });
    let spies: Record<'warn' | 'error' | 'debug', jest.SpyInstance>;

    beforeEach(() => {
      spies = {
        warn: jest.spyOn(Logger.prototype, 'warn').mockImplementation(),
        error: jest.spyOn(Logger.prototype, 'error').mockImplementation(),
        debug: jest.spyOn(Logger.prototype, 'debug').mockImplementation(),
      };
    });
    afterEach(() => jest.restoreAllMocks());

    it('should log only the error name and HTTP status at error level when it dead-letters, and keep the text at debug', async () => {
      const { processor } = build(() => Promise.reject(esError(false)));

      await processor.process(message, noop);

      const errorLog = JSON.stringify(spies.error.mock.calls);
      expect(errorLog).toContain('SearchIndexingError');
      expect(errorLog).toContain('400');
      expect(errorLog).not.toContain('es-prod');
      expect(JSON.stringify(spies.debug.mock.calls)).toContain('es-prod');
    });

    it('should log only the error name and HTTP status at warn level while retrying', async () => {
      let calls = 0;
      const { processor } = build(() => (++calls < 2 ? Promise.reject(esError(true)) : Promise.resolve()));

      await processor.process(message, noop);

      const warnLog = JSON.stringify(spies.warn.mock.calls);
      expect(warnLog).toContain('SearchIndexingError');
      expect(warnLog).not.toContain('es-prod');
    });
  });

  it('should dead-letter a message the decoder rejects, without running the handler', async () => {
    const handle = jest.fn(noop);
    const { processor, sink } = build(handle, {
      decode: () => Promise.reject(new Error('not avro')),
    });

    await expect(processor.process(message, noop)).resolves.toBe('DEAD_LETTERED');
    expect(handle).not.toHaveBeenCalled();
    expect(sink.letters).toEqual([expect.objectContaining({ reason: 'NON_RETRYABLE', error: 'not avro' })]);
  });

  it('should retry when the registry is unreachable', async () => {
    let decodes = 0;
    const { processor, sink } = build(noop, {
      decode: () => {
        decodes += 1;
        if (decodes === 1) {
          return Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
        }
        return Promise.resolve(envelope);
      },
    });

    await expect(processor.process(message, noop)).resolves.toBe('PROCESSED');
    expect(decodes).toBe(2);
    expect(sink.letters).toEqual([]);
  });

  it('should retry when the dedupe store is unavailable, then process the event', async () => {
    const handle = jest.fn(noop);
    const inner = new MemoryStore();
    let hasCalls = 0;
    const flaky: IProcessedEventStore = {
      has: (key) => {
        hasCalls += 1;
        return hasCalls === 1 ? Promise.reject(new Error('Connection terminated unexpectedly')) : inner.has(key);
      },
      markProcessed: (key) => inner.markProcessed(key),
    };
    const { processor, sink } = build(handle, undefined, flaky);

    await expect(processor.process(message, noop)).resolves.toBe('PROCESSED');
    expect(handle).toHaveBeenCalledTimes(1);
    expect(sink.letters).toEqual([]);
  });

  it('should retry when recording the processed event fails', async () => {
    const handle = jest.fn(noop);
    const inner = new MemoryStore();
    let markCalls = 0;
    const flaky: IProcessedEventStore = {
      has: (key) => inner.has(key),
      markProcessed: (key) => {
        markCalls += 1;
        return markCalls === 1 ? Promise.reject(new Error('timeout exceeded when trying to connect')) : inner.markProcessed(key);
      },
    };
    const { processor, sink } = build(handle, undefined, flaky);

    await expect(processor.process(message, noop)).resolves.toBe('PROCESSED');
    expect(handle).toHaveBeenCalledTimes(2);
    expect(sink.letters).toEqual([]);
  });

  it('should dead-letter with RETRY_WINDOW_EXHAUSTED when the store stays unavailable', async () => {
    const handle = jest.fn(noop);
    const down: IProcessedEventStore = {
      has: () => Promise.reject(new Error('Connection terminated unexpectedly')),
      markProcessed: () => Promise.resolve(),
    };
    const { processor, sink } = build(handle, undefined, down);

    await expect(processor.process(message, noop)).resolves.toBe('DEAD_LETTERED');
    expect(handle).not.toHaveBeenCalled();
    expect(sink.letters).toEqual([expect.objectContaining({ reason: 'RETRY_WINDOW_EXHAUSTED' })]);
  });

  it('should dead-letter a handler TypeError at once', async () => {
    const handle = jest.fn(() => Promise.reject(new TypeError('x is undefined')));
    const { processor, sink } = build(handle);

    await expect(processor.process(message, noop)).resolves.toBe('DEAD_LETTERED');
    expect(handle).toHaveBeenCalledTimes(1);
    expect(sink.letters).toEqual([expect.objectContaining({ reason: 'NON_RETRYABLE' })]);
  });

  it('should dead-letter an empty message', async () => {
    const { processor, sink } = build(noop);
    await expect(processor.process({ ...message, value: null }, noop)).resolves.toBe('DEAD_LETTERED');
    expect(sink.letters).toEqual([expect.objectContaining({ reason: 'EMPTY_MESSAGE' })]);
  });

  it('should rethrow instead of dead-lettering when the consumer is stopping mid-retry', async () => {
    const { processor, sink } = build(() => Promise.reject(retryable()));
    processor.stop();

    await expect(processor.process(message, noop)).rejects.toThrow('es down');
    expect(sink.letters).toEqual([]);
  });

  it('should propagate a dead-letter publish failure so the offset is not committed', async () => {
    const { processor, sink } = build(() => Promise.reject(fatal()));
    sink.failWith = new Error('dlq broker down');
    await expect(processor.process(message, noop)).rejects.toThrow('dlq broker down');
  });
});
