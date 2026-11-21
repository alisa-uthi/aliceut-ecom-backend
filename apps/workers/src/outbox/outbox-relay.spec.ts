import { FakePublisher, FakeRelayStore, FakeSerializer, fakeRow } from './fakes.testing';
import { OutboxRelay } from './outbox-relay';
import { OutboxRelayStatus } from './outbox-relay-status';
import type { OutboxRelaySettings } from './outbox-relay.ports';

const SETTINGS: OutboxRelaySettings = { pollIntervalMs: 5, batchSize: 10, maxAttempts: 3, retryBaseMs: 500, retryMaxMs: 60_000 };

function build(store: FakeRelayStore, settings: Partial<OutboxRelaySettings> = {}) {
  const serializer = new FakeSerializer();
  const publisher = new FakePublisher();
  const status = new OutboxRelayStatus();
  const relay = new OutboxRelay(store, serializer, publisher, { ...SETTINGS, ...settings }, status);
  return { relay, serializer, publisher, status };
}

describe('OutboxRelay', () => {
  describe('runOnce', () => {
    it('should publish every PENDING row with the aggregate id as key and mark each PUBLISHED', async () => {
      const store = new FakeRelayStore([fakeRow(1), fakeRow(2)]);
      const { relay, publisher } = build(store);

      const pass = await relay.runOnce();

      expect(pass).toMatchObject({ acquired: true, claimed: 2, published: 2, failed: 0 });
      expect(publisher.sent.map((m) => m.key)).toEqual([store.rows[0]?.key, store.rows[1]?.key]);
      expect(store.rows.map((r) => r.status)).toEqual(['PUBLISHED', 'PUBLISHED']);
    });

    it('should build the envelope from the row: event_id is the outbox id, occurred_at is ISO UTC', async () => {
      const store = new FakeRelayStore([fakeRow(1)]);
      const { relay, serializer } = build(store);

      await relay.runOnce();

      expect(serializer.seen[0]).toEqual({
        topic: 'product.changed',
        envelope: {
          event_id: store.rows[0]?.id,
          event_type: 'product.changed',
          event_version: 1,
          occurred_at: '2026-09-02T14:30:00.000Z',
          correlation_id: '019268ab-0000-7000-8000-0000000000aa',
          payload: { n: 1 },
        },
      });
    });

    it('should never publish a PUBLISHED row again (US-P-10)', async () => {
      const store = new FakeRelayStore([fakeRow(1, { status: 'PUBLISHED' }), fakeRow(2)]);
      const { relay, publisher } = build(store);

      await relay.runOnce();
      await relay.runOnce();
      await relay.runOnce();

      expect(publisher.eventIds()).toEqual([store.rows[1]?.id]);
    });

    it('should do nothing when another relay holds the single-publisher lock', async () => {
      const store = new FakeRelayStore([fakeRow(1)]);
      store.holdLock = true;
      const { relay, publisher } = build(store);

      const pass = await relay.runOnce();

      expect(pass.acquired).toBe(false);
      expect(publisher.sent).toEqual([]);
      expect(store.rows[0]?.status).toBe('PENDING');
    });

    it('should record a failed publish, keep the row PENDING and carry on with other aggregates', async () => {
      const store = new FakeRelayStore([fakeRow(1), fakeRow(2)]);
      const { relay, publisher } = build(store);
      publisher.failFor.add(store.rows[0]?.id ?? '');

      const pass = await relay.runOnce();

      expect(pass).toMatchObject({ published: 1, failed: 1, exhausted: 0 });
      expect(store.rows[0]).toMatchObject({ status: 'PENDING', attempt_count: 1 });
      expect(store.rows[1]?.status).toBe('PUBLISHED');
    });

    it('should count a serializer failure (missing schema) as a failed attempt too', async () => {
      const store = new FakeRelayStore([fakeRow(1)]);
      const { relay, serializer, publisher } = build(store);
      serializer.failFor.add(store.rows[0]?.id ?? '');

      const pass = await relay.runOnce();

      expect(pass.failed).toBe(1);
      expect(publisher.sent).toEqual([]);
      expect(store.rows[0]).toMatchObject({ status: 'PENDING', attempt_count: 1 });
    });

    it('should move a row to FAILED once its attempt budget is spent', async () => {
      const store = new FakeRelayStore([fakeRow(1, { attempt_count: 2 })]);
      const { relay, publisher } = build(store, { maxAttempts: 3 });
      publisher.failFor.add(store.rows[0]?.id ?? '');

      const pass = await relay.runOnce();

      expect(pass).toMatchObject({ failed: 1, exhausted: 1 });
      expect(store.rows[0]).toMatchObject({ status: 'FAILED', attempt_count: 3 });
    });

    it('should leave a FAILED row alone afterwards', async () => {
      const store = new FakeRelayStore([fakeRow(1, { status: 'FAILED', attempt_count: 3 })]);
      const { relay, publisher } = build(store);

      await relay.runOnce();

      expect(publisher.sent).toEqual([]);
    });

    it('should hold a row back while its backoff has not elapsed, and publish it after', async () => {
      const store = new FakeRelayStore([fakeRow(1, { attempt_count: 2, idle_ms: 100 })]); // needs 1000 ms
      const { relay, publisher } = build(store);

      const early = await relay.runOnce();
      expect(early).toMatchObject({ published: 0, deferred: 1 });

      store.rows[0]!.idle_ms = 1000;
      const later = await relay.runOnce();
      expect(later.published).toBe(1);
      expect(publisher.sent).toHaveLength(1);
    });

    it('should not let a later row of the same aggregate overtake a failed or deferred one', async () => {
      const first = fakeRow(1);
      const second = fakeRow(2, { key: first.key });
      const other = fakeRow(3);
      const store = new FakeRelayStore([first, second, other]);
      const { relay, publisher } = build(store);
      publisher.failFor.add(first.id);

      const pass = await relay.runOnce();

      expect(pass).toMatchObject({ published: 1, failed: 1, deferred: 1 });
      expect(publisher.eventIds()).toEqual([other.id]);
      expect(store.rows.map((r) => r.status)).toEqual(['PENDING', 'PENDING', 'PUBLISHED']);
    });

    it('should roll the whole claim back when the pass throws mid-batch', async () => {
      const store = new FakeRelayStore([fakeRow(1), fakeRow(2), fakeRow(3)]);
      const { relay } = build(store);
      store.failMarkFor.add(store.rows[1]?.id ?? '');

      await expect(relay.runOnce()).rejects.toThrow('connection to server was lost');

      expect(store.rows.map((r) => r.status)).toEqual(['PENDING', 'PENDING', 'PENDING']);
    });

    it('should stop after the row in flight when asked, committing what it published', async () => {
      const store = new FakeRelayStore([fakeRow(1), fakeRow(2), fakeRow(3)]);
      const { relay, publisher } = build(store);
      const stop = new AbortController();
      publisher.beforeSend = (_m, count): void => {
        if (count === 1) {
          stop.abort();
        }
      };

      const pass = await relay.runOnce(stop.signal);

      expect(pass.published).toBe(1);
      expect(store.rows.map((r) => r.status)).toEqual(['PUBLISHED', 'PENDING', 'PENDING']);
    });

    it('should run each publish inside the row correlation context', async () => {
      const { getCorrelationId } = await import('@lib/shared');
      const store = new FakeRelayStore([fakeRow(1, { correlation_id: '019268ab-0000-7000-8000-0000000000bb' })]);
      const { relay, publisher } = build(store);
      const seen: Array<string | undefined> = [];
      publisher.beforeSend = (): void => {
        seen.push(getCorrelationId());
      };

      await relay.runOnce();

      expect(seen).toEqual(['019268ab-0000-7000-8000-0000000000bb']);
    });
  });

  describe('lifecycle', () => {
    it('should poll until stopped, report state, and close the publisher', async () => {
      const store = new FakeRelayStore([fakeRow(1)]);
      const { relay, publisher, status } = build(store, { pollIntervalMs: 2 });

      relay.start();
      await waitFor(() => store.rows[0]?.status === 'PUBLISHED');
      expect(status.snapshot()).toMatchObject({ running: true, lockHeld: true });
      await relay.stop();

      expect(status.snapshot().running).toBe(false);
      expect(publisher.closed).toBe(true);
      expect(store.claimCalls).toBeGreaterThan(0);
    });

    it('should survive a pass that throws and record it as a failed pass', async () => {
      const store = new FakeRelayStore([]);
      const claim = jest.spyOn(store, 'claimBatch').mockRejectedValueOnce(new Error('db down'));
      const { relay, status } = build(store, { pollIntervalMs: 2 });

      relay.start();
      await waitFor(() => claim.mock.calls.length >= 2);
      await relay.stop();

      expect(status.snapshot().lastError).toBeNull(); // cleared by the later successful pass
      expect(claim.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('should start only once', async () => {
      const store = new FakeRelayStore([]);
      const { relay } = build(store, { pollIntervalMs: 2 });

      relay.start();
      relay.start();
      await relay.stop();

      expect(store.claimCalls).toBeLessThanOrEqual(2);
    });
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met in time');
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
