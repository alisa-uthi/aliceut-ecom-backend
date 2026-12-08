
import { FakePublisher, FakeRelayStore, FakeSerializer, brokerDown, fakeRow } from './fakes.testing';
import { OutboxRelay } from './outbox-relay';
import type { OutboxRelaySettings } from './outbox-relay.ports';
import { EventSchemaMissingError } from '../errors/platform-errors';
import { WorkerStateRegistry } from '../health/worker-state.registry';

const SETTINGS: OutboxRelaySettings = {
  pollIntervalMs: 5,
  batchSize: 20,
  maxAttempts: 3,
  retryBaseMs: 500,
  retryMaxMs: 60_000,
  passDeadlineMs: 10_000,
  backlogCacheMs: 0,
  missingSchemaMaxPasses: 3,
  stopTimeoutMs: 150,
};

function build(store: FakeRelayStore, settings: Partial<OutboxRelaySettings> = {}) {
  const serializer = new FakeSerializer();
  const publisher = new FakePublisher();
  const relay = new OutboxRelay(store, serializer, publisher, { ...SETTINGS, ...settings }, new WorkerStateRegistry());
  const missing = (topic: string): void => {
    for (const row of store.rows.filter((r) => r.topic === topic)) {
      serializer.failFor.set(row.id, new EventSchemaMissingError(topic, `no schema for ${topic}`));
    }
  };
  return { relay, serializer, publisher, missing };
}

describe('OutboxRelay: a topic with no registered schema (item 1)', () => {
  it('should not block other topics: the poison topic is skipped and the rest publish', async () => {
    const poison = fakeRow(1, { topic: 'poison.topic' }); // the OLDEST row
    const store = new FakeRelayStore([poison, fakeRow(2), fakeRow(3, { topic: 'offer.changed' })]);
    const { relay, publisher, missing } = build(store);
    missing('poison.topic');

    const pass = await relay.runOnce();

    expect(publisher.eventIds()).toEqual([store.rows[1]?.id, store.rows[2]?.id]);
    expect(pass).toMatchObject({ published: 2, schemaMissing: 1, infrastructureFailure: false, failed: 0 });
    expect(poison).toMatchObject({ status: 'PENDING', attempt_count: 0 });
  });

  it('should skip every row of the missing topic in the pass, not only the first', async () => {
    const store = new FakeRelayStore([fakeRow(1, { topic: 'poison.topic' }), fakeRow(2, { topic: 'poison.topic' }), fakeRow(3)]);
    const { relay, publisher, serializer, missing } = build(store);
    missing('poison.topic');

    const pass = await relay.runOnce();

    expect(pass.schemaMissing).toBe(2);
    expect(publisher.eventIds()).toEqual([store.rows[2]?.id]);
    expect(serializer.seen.filter((s) => s.topic === 'poison.topic')).toHaveLength(1); // looked up once, not per row
  });

  it('should keep the order of every other key: a later row of a healthy key still follows its predecessor', async () => {
    const a1 = fakeRow(1);
    const poison = fakeRow(2, { topic: 'poison.topic' });
    const a2 = fakeRow(3, { key: a1.key });
    const store = new FakeRelayStore([a1, poison, a2]);
    const { relay, publisher, missing } = build(store);
    missing('poison.topic');

    await relay.runOnce();

    expect(publisher.eventIds()).toEqual([a1.id, a2.id]);
  });

  it('should hold back a later row on the SAME key as a skipped missing-topic row (nothing overtakes it)', async () => {
    const poison = fakeRow(1, { topic: 'poison.topic' });
    const behind = fakeRow(2, { key: poison.key, topic: 'offer.changed' });
    const store = new FakeRelayStore([poison, behind]);
    const { relay, publisher, missing } = build(store);
    missing('poison.topic');

    await relay.runOnce();

    expect(publisher.sent).toEqual([]);
    expect(behind.status).toBe('PENDING');
  });

  it('should spend no attempt while the budget lasts, and one attempt per pass on the oldest row once it is spent', async () => {
    const first = fakeRow(1, { topic: 'poison.topic' });
    const second = fakeRow(2, { topic: 'poison.topic' });
    const store = new FakeRelayStore([first, second]);
    const { relay, missing } = build(store, { missingSchemaMaxPasses: 3, maxAttempts: 10 });
    missing('poison.topic');

    for (let pass = 1; pass <= 2; pass += 1) {
      await relay.runOnce();
    }
    expect([first.attempt_count, second.attempt_count]).toEqual([0, 0]); // passes 1-2: free

    await relay.runOnce(); // pass 3: the budget is spent, one attempt on the oldest only
    expect([first.attempt_count, second.attempt_count]).toEqual([1, 0]);
    first.idle_ms = 10_000_000; // out of its retry backoff, as the claim query would see it
    await relay.runOnce();
    expect([first.attempt_count, second.attempt_count]).toEqual([2, 0]);
  });

  it('should reach FAILED once the budget is spent and the attempts run out, so it is not silent forever', async () => {
    const row = fakeRow(1, { topic: 'poison.topic' });
    const store = new FakeRelayStore([row]);
    const { relay, missing } = build(store, { missingSchemaMaxPasses: 2, maxAttempts: 2 });
    missing('poison.topic');

    for (let pass = 1; pass <= 6 && row.status !== 'FAILED'; pass += 1) {
      row.idle_ms = 10_000_000;
      await relay.runOnce();
    }

    expect(row).toMatchObject({ status: 'FAILED', attempt_count: 2 });
  });

  it('should reset the count when the topic publishes again, so a schema registered later starts clean', async () => {
    const row = fakeRow(1, { topic: 'poison.topic' });
    const store = new FakeRelayStore([row]);
    const { relay, serializer, missing } = build(store, { missingSchemaMaxPasses: 3 });
    missing('poison.topic');
    await relay.runOnce();
    await relay.runOnce();
    serializer.failFor.clear(); // schema-init finally ran

    await relay.runOnce();
    expect(row.status).toBe('PUBLISHED');

    const next = fakeRow(2, { topic: 'poison.topic' });
    store.rows.push(next);
    serializer.failFor.set(next.id, new EventSchemaMissingError('poison.topic', 'gone again'));
    await relay.runOnce();
    expect(next.attempt_count).toBe(0); // counted from 1 again, not from 3
  });

  it('should still treat a true outage as pass-level: the pass stops and nothing spends an attempt', async () => {
    const store = new FakeRelayStore([fakeRow(1), fakeRow(2), fakeRow(3)]);
    const { relay, publisher } = build(store);
    publisher.failFor.set(store.rows[1]?.id ?? '', brokerDown());

    const pass = await relay.runOnce();

    expect(pass).toMatchObject({ infrastructureFailure: true, published: 1, failed: 0, schemaMissing: 0 });
    expect(store.rows.map((r) => r.attempt_count)).toEqual([1, 0, 0]);
  });

  it('should treat an outage that hits while a topic is missing as an outage', async () => {
    const store = new FakeRelayStore([fakeRow(1, { topic: 'poison.topic' }), fakeRow(2)]);
    const { relay, publisher, missing } = build(store);
    missing('poison.topic');
    publisher.failFor.set(store.rows[1]?.id ?? '', brokerDown());

    const pass = await relay.runOnce();

    expect(pass).toMatchObject({ infrastructureFailure: true, schemaMissing: 1 });
    expect(store.rows.every((r) => r.attempt_count === 0)).toBe(true);
  });

  it('should log once per topic, naming the topic, not once per row or per pass', async () => {
    const store = new FakeRelayStore([fakeRow(1, { topic: 'poison.topic' }), fakeRow(2, { topic: 'poison.topic' })]);
    const { relay, missing } = build(store);
    missing('poison.topic');
    const errors = jest.spyOn((relay as unknown as { logger: { error: (...a: unknown[]) => void } }).logger, 'error').mockImplementation(() => undefined);

    await relay.runOnce();
    await relay.runOnce();

    const lines = errors.mock.calls.filter((c) => (c[0] as { message?: string }).message === 'outbox topic has no registered schema, skipping it');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.[0]).toMatchObject({ context: { topic: 'poison.topic' } });
  });
});

describe('OutboxRelay: a terminal failure is always logged (item 7)', () => {
  it('should not let an earlier non-terminal "row failed" line suppress the terminal one for the same row', async () => {
    const row = fakeRow(1, { attempt_count: 1 });
    const store = new FakeRelayStore([row]);
    const { relay, publisher } = build(store, { maxAttempts: 3 });
    const errors = jest.spyOn((relay as unknown as { logger: { error: (...a: unknown[]) => void } }).logger, 'error').mockImplementation(() => undefined);
    publisher.failFor.set(row.id, new Error('payload does not fit the schema'));

    await relay.runOnce(); // attempt 2, not terminal
    row.idle_ms = 10_000_000;
    await relay.runOnce(); // attempt 3, terminal

    const lines = errors.mock.calls
      .map((c) => c[0] as { message: string; context: { terminal: boolean } })
      .filter((l) => l.message === 'outbox row failed');
    expect(lines.map((l) => l.context.terminal)).toEqual([false, true]);
  });

  it('should still collapse an identical repeat of the same non-terminal failure', async () => {
    const rows = [fakeRow(1, { attempt_count: 0 })];
    const store = new FakeRelayStore(rows);
    const { relay, publisher } = build(store, { maxAttempts: 50 });
    const errors = jest.spyOn((relay as unknown as { logger: { error: (...a: unknown[]) => void } }).logger, 'error').mockImplementation(() => undefined);
    publisher.failFor.set(rows[0]?.id ?? '', new Error('bad payload'));

    await relay.runOnce();

    expect(errors.mock.calls.filter((c) => (c[0] as { message?: string }).message === 'outbox row failed')).toHaveLength(1);
  });
});

describe('OutboxRelay: a send that never answers (item 4)', () => {
  it('should abandon an in-flight publish at the pass deadline, treat it as infrastructure and commit what was published', async () => {
    const store = new FakeRelayStore([fakeRow(1), fakeRow(2), fakeRow(3)]);
    const { relay, publisher } = build(store, { passDeadlineMs: 100 });
    publisher.publish = (message): Promise<void> => {
      if (publisher.sent.length >= 1) {
        return new Promise<void>(() => undefined); // the second send never resolves
      }
      publisher.sent.push(message);
      return Promise.resolve();
    };

    const started = Date.now();
    const pass = await relay.runOnce();

    expect(Date.now() - started).toBeLessThan(2000);
    expect(pass).toMatchObject({ published: 1, infrastructureFailure: true, failed: 0 });
    expect(store.rows.map((r) => [r.status, r.attempt_count])).toEqual([['PUBLISHED', 1], ['PENDING', 0], ['PENDING', 0]]);
  });

  it('should not turn the abandoned send into an unhandled rejection when it fails late', async () => {
    const store = new FakeRelayStore([fakeRow(1)]);
    const { relay, publisher } = build(store, { passDeadlineMs: 50 });
    let rejectLate: (error: Error) => void = () => undefined;
    publisher.publish = (): Promise<void> =>
      new Promise<void>((_resolve, reject) => {
        rejectLate = reject;
      });
    const unhandled = jest.fn();
    process.once('unhandledRejection', unhandled);

    await relay.runOnce();
    rejectLate(new Error('late broker failure'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off('unhandledRejection', unhandled);

    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('OutboxRelay.stop with a pass that never finishes (item 4)', () => {
  it('should give up on the pass after OUTBOX_STOP_TIMEOUT_MS instead of hanging, and still close the publisher', async () => {
    const store = new FakeRelayStore([fakeRow(1)]);
    const { relay, publisher } = build(store, { stopTimeoutMs: 120, passDeadlineMs: 60_000 });
    publisher.publish = (): Promise<void> => new Promise<void>(() => undefined);
    relay.start();
    await new Promise((resolve) => setTimeout(resolve, 30)); // the pass is now stuck in the send

    const started = Date.now();
    await relay.stop();

    expect(Date.now() - started).toBeLessThan(2000);
    expect(publisher.closed).toBe(true);
  });
});
