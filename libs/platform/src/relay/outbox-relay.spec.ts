import { getCorrelationId } from '@lib/shared';

import { FakePublisher, FakeRelayStore, FakeSerializer, badPayload, brokerDown, fakeRow } from './fakes.testing';
import { OutboxRelay } from './outbox-relay';
import type { OutboxRelaySettings } from './outbox-relay.ports';
import { EventInfrastructureError } from '../errors/platform-errors';
import { WorkerStateRegistry } from '../health/worker-state.registry';

// The relay's loop pause uses node:timers/promises, which Jest fake timers do not patch. Route it through
// the global setTimeout (looked up per call) so the fake clock drives it; abort rejects like the real one.
// This shim applies to the WHOLE file, including the tests that run on real timers. The exact gaps asserted
// in the A1 test also depend on the fakes (store, publisher, serializer) being microtask-only: any real
// I/O or real timer inside a pass would add fake-clock-invisible latency and skew the gaps.
jest.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value?: unknown, options?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      // Inline: jest.mock factories are hoisted and cannot close over outer helpers.
      const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
      const signal = options?.signal;
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortError());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
}));

const SETTINGS: OutboxRelaySettings = {
  pollIntervalMs: 5,
  batchSize: 10,
  maxAttempts: 3,
  retryBaseMs: 500,
  retryMaxMs: 60_000,
  passDeadlineMs: 10_000,
  backlogCacheMs: 0,
  missingSchemaMaxPasses: 3,
  stopTimeoutMs: 500,
};

function build(store: FakeRelayStore, settings: Partial<OutboxRelaySettings> = {}) {
  const serializer = new FakeSerializer();
  const publisher = new FakePublisher();
  const registry = new WorkerStateRegistry();
  const relay = new OutboxRelay(store, serializer, publisher, { ...SETTINGS, ...settings }, registry);
  return { relay, serializer, publisher, registry };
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

    it('should publish a brand-new row even when its idle time is negative (clock skew)', async () => {
      const store = new FakeRelayStore([fakeRow(1, { attempt_count: 0, idle_ms: -10_000 })]);
      const { relay, publisher } = build(store);

      const pass = await relay.runOnce();

      expect(pass.published).toBe(1);
      expect(publisher.sent).toHaveLength(1);
    });

    describe('row-class failures spend attempts (A1)', () => {
      it('should record a failed publish, keep the row PENDING and carry on with other aggregates', async () => {
        const store = new FakeRelayStore([fakeRow(1), fakeRow(2)]);
        const { relay, publisher } = build(store);
        publisher.failFor.set(store.rows[0]?.id ?? '', badPayload());

        const pass = await relay.runOnce();

        expect(pass).toMatchObject({ published: 1, failed: 1, exhausted: 0, infrastructureFailure: false });
        expect(store.rows[0]).toMatchObject({ status: 'PENDING', attempt_count: 1 });
        expect(store.rows[1]?.status).toBe('PUBLISHED');
      });

      it('should count a serialisation failure as a failed attempt too', async () => {
        const store = new FakeRelayStore([fakeRow(1)]);
        const { relay, serializer, publisher } = build(store);
        serializer.failFor.set(store.rows[0]?.id ?? '', badPayload());

        const pass = await relay.runOnce();

        expect(pass.failed).toBe(1);
        expect(publisher.sent).toEqual([]);
        expect(store.rows[0]).toMatchObject({ status: 'PENDING', attempt_count: 1 });
      });

      it('should move a row to FAILED once its attempt budget is spent', async () => {
        const store = new FakeRelayStore([fakeRow(1, { attempt_count: 2 })]);
        const { relay, publisher } = build(store, { maxAttempts: 3 });
        publisher.failFor.set(store.rows[0]?.id ?? '', badPayload());

        const pass = await relay.runOnce();

        expect(pass).toMatchObject({ failed: 1, exhausted: 1 });
        expect(store.rows[0]).toMatchObject({ status: 'FAILED', attempt_count: 3 });
      });
    });

    describe('infrastructure failures spend no attempt (A1)', () => {
      it('should stop the pass, keep every attempt_count at zero and flag the pass', async () => {
        const store = new FakeRelayStore([fakeRow(1), fakeRow(2), fakeRow(3)]);
        const { relay, publisher } = build(store);
        publisher.failFor.set(store.rows[1]?.id ?? '', brokerDown());

        const pass = await relay.runOnce();

        expect(pass).toMatchObject({ published: 1, failed: 0, infrastructureFailure: true });
        expect(store.rows.map((r) => [r.status, r.attempt_count])).toEqual([
          ['PUBLISHED', 1],
          ['PENDING', 0],
          ['PENDING', 0],
        ]);
      });

      it('should never turn a row FAILED however many passes meet a dead broker', async () => {
        const store = new FakeRelayStore([fakeRow(1)]);
        const { relay, publisher } = build(store, { maxAttempts: 2 });
        publisher.failFor.set(store.rows[0]?.id ?? '', brokerDown());

        for (let i = 0; i < 10; i += 1) {
          await relay.runOnce();
        }

        expect(store.rows[0]).toMatchObject({ status: 'PENDING', attempt_count: 0 });
      });

      it('should treat a missing schema subject (infrastructure from the serializer) as pass-level, not row-burning', async () => {
        const store = new FakeRelayStore([fakeRow(1)]);
        const { relay, serializer } = build(store);
        serializer.failFor.set(store.rows[0]?.id ?? '', new EventInfrastructureError('no subject'));

        const pass = await relay.runOnce();

        expect(pass).toMatchObject({ infrastructureFailure: true, failed: 0 });
        expect(store.rows[0]).toMatchObject({ status: 'PENDING', attempt_count: 0 });
      });
    });

    describe('per-aggregate ordering (A2)', () => {
      it('should not let a later row of the same aggregate overtake a failed one in the same pass', async () => {
        const first = fakeRow(1);
        const second = fakeRow(2, { key: first.key });
        const other = fakeRow(3);
        const store = new FakeRelayStore([first, second, other]);
        const { relay, publisher } = build(store);
        publisher.failFor.set(first.id, badPayload());

        const pass = await relay.runOnce();

        expect(pass).toMatchObject({ published: 1, failed: 1, deferred: 1 });
        expect(publisher.eventIds()).toEqual([other.id]);
        expect(store.rows.map((r) => r.status)).toEqual(['PENDING', 'PENDING', 'PUBLISHED']);
      });

      it('should never publish a later row of the same key while an earlier one is FAILED', async () => {
        const failed = fakeRow(1, { status: 'FAILED', attempt_count: 3 });
        const behind = fakeRow(2, { key: failed.key });
        const other = fakeRow(3);
        const store = new FakeRelayStore([failed, behind, other]);
        const { relay, publisher } = build(store);

        await relay.runOnce();
        await relay.runOnce();

        expect(publisher.eventIds()).toEqual([other.id]);
        expect(behind.status).toBe('PENDING');
      });

      it('should release the key once the FAILED row is re-driven, oldest first', async () => {
        const failed = fakeRow(1, { status: 'FAILED', attempt_count: 3 });
        const behind = fakeRow(2, { key: failed.key });
        const store = new FakeRelayStore([failed, behind]);
        const { relay, publisher } = build(store);
        await relay.runOnce();
        expect(publisher.sent).toEqual([]);

        failed.status = 'PENDING';
        failed.attempt_count = 0; // what outbox:redrive does
        await relay.runOnce();

        expect(publisher.eventIds()).toEqual([failed.id, behind.id]);
      });
    });

    describe('retry backoff (C3)', () => {
      it('should hold a row back while its backoff has not elapsed, and publish it after', async () => {
        const store = new FakeRelayStore([fakeRow(1, { attempt_count: 2, idle_ms: 100 })]); // needs 1000 ms
        const { relay, publisher } = build(store);

        const early = await relay.runOnce();
        expect(early).toMatchObject({ claimed: 0, published: 0 });

        store.rows[0]!.idle_ms = 1000;
        const later = await relay.runOnce();
        expect(later.published).toBe(1);
        expect(publisher.sent).toHaveLength(1);
      });

      it('should not let rows inside their backoff occupy claim slots ahead of ready rows', async () => {
        const waiting = Array.from({ length: 5 }, (_, i) => fakeRow(i + 1, { attempt_count: 1, idle_ms: 0 }));
        const ready = fakeRow(10);
        const store = new FakeRelayStore([...waiting, ready]);
        const { relay, publisher } = build(store, { batchSize: 2 });

        const pass = await relay.runOnce();

        expect(pass).toMatchObject({ claimed: 1, published: 1 });
        expect(publisher.eventIds()).toEqual([ready.id]);
      });
    });

    describe('pass deadline (C2)', () => {
      it('should stop taking new rows after the deadline and commit what it published', async () => {
        const store = new FakeRelayStore([fakeRow(1), fakeRow(2), fakeRow(3)]);
        const { relay, publisher } = build(store, { passDeadlineMs: 100 });
        publisher.beforeSend = async (): Promise<void> => {
          await new Promise((resolve) => setTimeout(resolve, 150));
        };

        const pass = await relay.runOnce();

        expect(pass).toMatchObject({ published: 1, deadlineReached: true });
        expect(store.rows.map((r) => r.status)).toEqual(['PUBLISHED', 'PENDING', 'PENDING']);
      });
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
    it('should poll until stopped and close the publisher', async () => {
      const store = new FakeRelayStore([fakeRow(1)]);
      const { relay, publisher } = build(store, { pollIntervalMs: 2 });

      relay.start();
      await waitFor(() => store.rows[0]?.status === 'PUBLISHED');
      expect(relay.lockHeld()).toBe(true);
      await relay.stop();

      expect(relay.lockHeld()).toBe(false);
      expect(publisher.closed).toBe(true);
      expect(store.claimCalls).toBeGreaterThan(0);
    });

    it('should register itself with the worker state registry on start (B)', async () => {
      const store = new FakeRelayStore([fakeRow(1), fakeRow(2, { status: 'FAILED', attempt_count: 3 })]);
      const { relay, registry } = build(store, { pollIntervalMs: 2 });

      expect(registry.relay).toBeUndefined();
      relay.start();
      await waitFor(() => store.rows[0]?.status === 'PUBLISHED');

      expect(registry.relay?.lockHeld()).toBe(true);
      await expect(registry.relay?.backlog()).resolves.toMatchObject({ failedCount: 1 });
      await relay.stop();
    });

    it('should survive a pass that throws and carry on', async () => {
      const store = new FakeRelayStore([]);
      const claim = jest.spyOn(store, 'claimBatch').mockRejectedValueOnce(new Error('db down'));
      const { relay } = build(store, { pollIntervalMs: 2, retryBaseMs: 1, retryMaxMs: 5 });

      relay.start();
      await waitFor(() => claim.mock.calls.length >= 2);
      await relay.stop();

      expect(claim.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    it('should back the whole loop off exponentially after infrastructure failures and reset on success (A1)', async () => {
      // Fake clock: the backoff has no jitter, so every gap is exact (base * 2^(n-1), capped).
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const store = new FakeRelayStore([fakeRow(1)]);
      const { relay, publisher } = build(store, { pollIntervalMs: 1, retryBaseMs: 40, retryMaxMs: 160 });
      try {
        publisher.failFor.set(store.rows[0]?.id ?? '', brokerDown());
        const stamps: number[] = [];
        const realClaim = store.claimBatch.bind(store);
        jest.spyOn(store, 'claimBatch').mockImplementation((...args) => {
          stamps.push(Date.now());
          return realClaim(...args);
        });
        const gapsFrom = (start: number) => stamps.slice(start).map((t, i) => t - (stamps[start + i - 1] ?? t));

        relay.start();
        for (let i = 0; i < 1000 && stamps.length < 5; i += 1) {
          await jest.advanceTimersByTimeAsync(1);
        }
        const gaps = gapsFrom(1);
        publisher.failFor.clear();
        for (let i = 0; i < 1000 && store.rows[0]?.status !== 'PUBLISHED'; i += 1) {
          await jest.advanceTimersByTimeAsync(1);
        }
        expect(gaps).toEqual([40, 80, 160, 160]); // doubling, then capped at retryMaxMs
        expect(store.rows[0]).toMatchObject({ status: 'PUBLISHED', attempt_count: 1 });

        // Re-arm the failure with a second row: a reset backoff restarts at the base (40), not the cap (160).
        store.rows.push(fakeRow(2));
        publisher.failFor.set(store.rows[1]?.id ?? '', brokerDown());
        const mark = stamps.length;
        for (let i = 0; i < 1000 && stamps.length < mark + 4; i += 1) {
          await jest.advanceTimersByTimeAsync(1);
        }
        // stamps[mark - 1] is the pass that published row 1; the first failing pass follows at the poll
        // interval, so the first backoff gap is the one between the first and second failing passes.
        expect(gapsFrom(mark + 1)[0]).toBe(40);
      } finally {
        const stopping = relay.stop();
        await jest.advanceTimersByTimeAsync(6000);
        await stopping;
        jest.useRealTimers();
      }
    });

    it('should start only once', async () => {
      const store = new FakeRelayStore([]);
      const { relay } = build(store, { pollIntervalMs: 2 });

      relay.start();
      relay.start();
      await relay.stop();

      expect(store.claimCalls).toBeLessThanOrEqual(2);
    });

    it('should not throw from stop() when the producer fails to close', async () => {
      const { relay, publisher } = build(new FakeRelayStore([]), { pollIntervalMs: 2 });
      publisher.closeError = new Error('broker gone');

      relay.start();

      await expect(relay.stop()).resolves.toBeUndefined();
    });

    it('should not hang stop() on a producer close that never settles', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      const { relay, publisher } = build(new FakeRelayStore([]), { pollIntervalMs: 2 });
      try {
        publisher.closeNeverResolves = true;

        const stopping = relay.stop();
        await jest.advanceTimersByTimeAsync(6000);

        await expect(stopping).resolves.toBeUndefined();
      } finally {
        // A failed assertion must not leave the loop running on fake timers; the clock must keep advancing.
        const stopped = relay.stop();
        await jest.advanceTimersByTimeAsync(6000);
        await stopped;
        jest.useRealTimers();
      }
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
