import { Logger } from '@nestjs/common';
import type { Kafka } from 'kafkajs';

import { KafkaGroupConsumer } from './kafka-group-consumer';
import type { MessageProcessor } from './message-processor';

type Listener = (event: unknown) => void;

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

class FakeKafkaConsumer {
  readonly events = { GROUP_JOIN: 'consumer.group_join', CRASH: 'consumer.crash' };
  readonly listeners = new Map<string, Listener>();
  readonly calls: string[] = [];
  runConfig: { eachMessage(payload: unknown): Promise<void> } | undefined;
  connectGate: Promise<void> = Promise.resolve();
  subscribeResult: Promise<void> = Promise.resolve();
  runGate: Promise<void> = Promise.resolve();

  on(eventName: string, listener: Listener): void {
    this.listeners.set(eventName, listener);
  }
  async connect(): Promise<void> {
    this.calls.push('connect');
    await this.connectGate;
  }
  async subscribe(): Promise<void> {
    this.calls.push('subscribe');
    await this.subscribeResult;
  }
  async run(config: { eachMessage(payload: unknown): Promise<void> }): Promise<void> {
    this.calls.push('run');
    this.runConfig = config;
    await this.runGate;
  }
  disconnect(): Promise<void> {
    this.calls.push('disconnect');
    return Promise.resolve();
  }
  count(name: string): number {
    return this.calls.filter((call) => call === name).length;
  }
}

function build(kafkaConsumer = new FakeKafkaConsumer()) {
  const consumerFactory = jest.fn(() => kafkaConsumer);
  const kafka = { consumer: consumerFactory } as unknown as Kafka;
  const processor = {
    process: jest.fn<Promise<string>, [unknown, () => Promise<void>]>(() => Promise.resolve('PROCESSED')),
    stop: jest.fn((): void => {
      kafkaConsumer.calls.push('processor.stop');
    }),
  };
  const consumer = new KafkaGroupConsumer(kafka, { group: 'search.offer', topic: 'offer.changed' }, processor as unknown as MessageProcessor, 30_000);
  return { consumer, kafkaConsumer, consumerFactory, processor };
}

describe('KafkaGroupConsumer', () => {
  it('should disconnect and never run when stop is called while connect is in flight', async () => {
    const connectGate = deferred();
    const fake = new FakeKafkaConsumer();
    fake.connectGate = connectGate.promise;
    const { consumer } = build(fake);

    const starting = consumer.start();
    const stopping = consumer.stop();
    connectGate.resolve();
    await starting;
    await stopping;

    expect(fake.count('run')).toBe(0);
    expect(fake.count('subscribe')).toBe(0);
    expect(fake.count('disconnect')).toBeGreaterThanOrEqual(1);
  });

  it('should disconnect when stop is called while run is in flight', async () => {
    const runGate = deferred();
    const fake = new FakeKafkaConsumer();
    fake.runGate = runGate.promise;
    const { consumer } = build(fake);

    const starting = consumer.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(fake.count('run')).toBe(1);
    const stopping = consumer.stop();
    runGate.resolve();
    await expect(starting).resolves.toBeUndefined();
    await stopping;

    // stop's own disconnect plus the start-side abort after run returns
    expect(fake.count('disconnect')).toBe(2);
  });

  it('should do nothing when start is called after stop', async () => {
    const { consumer, consumerFactory } = build();

    await consumer.stop();
    await consumer.start();

    expect(consumerFactory).not.toHaveBeenCalled();
  });

  it('should stop the processor before disconnecting and report zero partitions', async () => {
    const { consumer, kafkaConsumer } = build();
    await consumer.start();

    const join = kafkaConsumer.listeners.get(kafkaConsumer.events.GROUP_JOIN);
    join?.({ payload: { memberAssignment: { 'offer.changed': [0, 1] } } });
    expect(consumer.assignedPartitions()).toBe(2);

    await consumer.stop();

    const calls = kafkaConsumer.calls;
    expect(calls.indexOf('processor.stop')).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf('disconnect')).toBeGreaterThan(calls.indexOf('processor.stop'));
    expect(consumer.assignedPartitions()).toBe(0);
  });

  it('should set lastEventAt only after the processor returns', async () => {
    const gate = deferred();
    const { consumer, kafkaConsumer, processor } = build();
    processor.process.mockImplementation(async () => {
      await gate.promise;
      return 'PROCESSED';
    });
    await consumer.start();

    const eachMessage = kafkaConsumer.runConfig?.eachMessage;
    expect(eachMessage).toBeDefined();
    const handling = eachMessage?.({
      topic: 'offer.changed',
      partition: 0,
      message: { offset: '1', key: null, value: Buffer.from('x') },
      heartbeat: () => Promise.resolve(),
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(consumer.lastEventAt()).toBeUndefined();

    gate.resolve();
    await handling;

    expect(consumer.lastEventAt()).toBeInstanceOf(Date);
  });

  it('should disconnect and rethrow when subscribe fails', async () => {
    const fake = new FakeKafkaConsumer();
    const failure = new Error('topic missing');
    fake.subscribeResult = Promise.reject(failure);
    fake.subscribeResult.catch(() => undefined);
    const { consumer } = build(fake);

    await expect(consumer.start()).rejects.toBe(failure);

    expect(fake.count('disconnect')).toBeGreaterThanOrEqual(1);
  });

  describe('heartbeat while a message is processed', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    async function startHeld(heartbeat: jest.Mock) {
      const gate = deferred();
      const built = build();
      built.processor.process.mockImplementation(async () => {
        await gate.promise;
        return 'PROCESSED';
      });
      await built.consumer.start();
      const handling = built.kafkaConsumer.runConfig?.eachMessage({
        topic: 'offer.changed',
        partition: 0,
        message: { offset: '1', key: null, value: Buffer.from('x') },
        heartbeat,
      });
      return { gate, handling: handling as Promise<void>, ...built };
    }

    it('should heartbeat at the interval while a message is held open and stop afterwards', async () => {
      jest.useFakeTimers();
      const heartbeat = jest.fn((): Promise<void> => Promise.resolve());
      const { gate, handling } = await startHeld(heartbeat);

      expect(heartbeat).not.toHaveBeenCalled();
      jest.advanceTimersByTime(5000); // 30000 / 6
      expect(heartbeat).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(10_000);
      expect(heartbeat).toHaveBeenCalledTimes(3);

      gate.resolve();
      await handling;
      jest.advanceTimersByTime(60_000);
      expect(heartbeat).toHaveBeenCalledTimes(3);
    });

    it('should pass the same interval to kafkajs', async () => {
      const { consumer, consumerFactory } = build();
      await consumer.start();
      expect(consumerFactory.mock.calls[0]).toEqual([expect.objectContaining({ heartbeatInterval: 5000 })]);
    });

    it('should not fail the message when a heartbeat rejects', async () => {
      jest.useFakeTimers();
      const heartbeat = jest.fn((): Promise<void> => Promise.reject(new Error('rebalancing')));
      const { gate, handling } = await startHeld(heartbeat);

      jest.advanceTimersByTime(5000);
      expect(heartbeat).toHaveBeenCalledTimes(1);
      gate.resolve();
      await expect(handling).resolves.toBeUndefined();
    });

    describe('a failing timer heartbeat', () => {
      type Beat = () => Promise<void>;
      let warn: jest.SpyInstance;

      beforeEach(() => {
        warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      });
      afterEach(() => {
        warn.mockRestore();
      });

      async function startWithProcessorBeat(heartbeat: jest.Mock) {
        const gate = deferred();
        const built = build();
        let beat: Beat | undefined;
        built.processor.process.mockImplementation(async (_message: unknown, heartbeatFn: Beat) => {
          beat = heartbeatFn;
          await gate.promise;
          return 'PROCESSED';
        });
        await built.consumer.start();
        const handling = built.kafkaConsumer.runConfig?.eachMessage({
          topic: 'offer.changed',
          partition: 3,
          message: { offset: '42', key: null, value: Buffer.from('x') },
          heartbeat,
        }) as Promise<void>;
        return { gate, handling, beat: () => beat as Beat, ...built };
      }

      it('should log one warning and make the processor heartbeat reject with that error', async () => {
        jest.useFakeTimers();
        const failure = new Error('rebalancing');
        const heartbeat = jest.fn((): Promise<void> => Promise.reject(failure));
        const { gate, handling, beat } = await startWithProcessorBeat(heartbeat);

        await jest.advanceTimersByTimeAsync(5000);

        expect(warn).toHaveBeenCalledTimes(1);
        const logged = JSON.stringify(warn.mock.calls[0]);
        expect(logged).toContain('rebalancing');
        expect(logged).toContain('offer.changed');
        expect(logged).toContain('42');
        expect(logged).toContain('search.offer');
        await expect(beat()()).rejects.toBe(failure);
        expect(heartbeat).toHaveBeenCalledTimes(1);

        gate.resolve();
        await handling;
      });

      it('should not log again when the timer heartbeat rejects a second time in the same message', async () => {
        jest.useFakeTimers();
        const heartbeat = jest.fn((): Promise<void> => Promise.reject(new Error('rebalancing')));
        const { gate, handling } = await startWithProcessorBeat(heartbeat);

        await jest.advanceTimersByTimeAsync(15_000);

        expect(heartbeat).toHaveBeenCalledTimes(3);
        expect(warn).toHaveBeenCalledTimes(1);
        gate.resolve();
        await handling;
      });

      it('should call the real heartbeat when the timer has not failed', async () => {
        jest.useFakeTimers();
        const heartbeat = jest.fn((): Promise<void> => Promise.resolve());
        const { gate, handling, beat } = await startWithProcessorBeat(heartbeat);

        await expect(beat()()).resolves.toBeUndefined();

        expect(heartbeat).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
        gate.resolve();
        await handling;
      });

      it('should reject the message, so the offset is not committed, when the processor rethrows the surfaced failure', async () => {
        jest.useFakeTimers();
        const failure = new Error('rebalancing');
        const heartbeat = jest.fn((): Promise<void> => Promise.reject(failure));
        const gate = deferred();
        const { consumer, kafkaConsumer, processor } = build();
        processor.process.mockImplementation(async (_message: unknown, heartbeatFn: () => Promise<void>) => {
          await gate.promise;
          await heartbeatFn(); // the between-attempt heartbeat of an in-place retry
          return 'PROCESSED';
        });
        await consumer.start();
        const handling = kafkaConsumer.runConfig?.eachMessage({
          topic: 'offer.changed',
          partition: 0,
          message: { offset: '1', key: null, value: Buffer.from('x') },
          heartbeat,
        }) as Promise<void>;
        const outcome = expect(handling).rejects.toBe(failure);

        await jest.advanceTimersByTimeAsync(5000);
        gate.resolve();
        await outcome;

        expect(consumer.lastEventAt()).toBeUndefined();
      });

      it('should clear the interval when process resolves and when it rejects', async () => {
        jest.useFakeTimers();
        const heartbeat = jest.fn((): Promise<void> => Promise.resolve());
        const resolved = await startWithProcessorBeat(heartbeat);
        resolved.gate.resolve();
        await resolved.handling;
        await jest.advanceTimersByTimeAsync(60_000);
        expect(heartbeat).toHaveBeenCalledTimes(0);

        const rejecting = build();
        rejecting.processor.process.mockImplementation(() => Promise.reject(new Error('dead letter publish failed')));
        await rejecting.consumer.start();
        const handling = rejecting.kafkaConsumer.runConfig?.eachMessage({
          topic: 'offer.changed',
          partition: 0,
          message: { offset: '1', key: null, value: Buffer.from('x') },
          heartbeat,
        }) as Promise<void>;
        await expect(handling).rejects.toThrow('dead letter publish failed');
        await jest.advanceTimersByTimeAsync(60_000);
        expect(heartbeat).toHaveBeenCalledTimes(0);
      });
    });
  });
});
