import { MetricsRegistry, WorkerStateRegistry, type RelayBacklog } from '@lib/platform';

import { OutboxRelayMetrics } from './outbox-relay-metrics';

const BACKLOG: RelayBacklog = { pendingCount: 12, oldestPendingAgeMs: 4500, failedCount: 2, oldestFailedAgeMs: 90_000 };

function build(): { metrics: MetricsRegistry; state: WorkerStateRegistry } {
  const metrics = new MetricsRegistry();
  const state = new WorkerStateRegistry();
  new OutboxRelayMetrics(metrics, state).onModuleInit();
  return { metrics, state };
}

describe('OutboxRelayMetrics', () => {
  it('should register exactly the four outbox gauges health.md names, and no more', () => {
    const { metrics } = build();

    // The collect-error counter is the registry's own, not one of these four.
    expect(metrics.names().sort()).toEqual([
      'aliceut_outbox_failed',
      'aliceut_outbox_oldest_pending_age_seconds',
      'aliceut_outbox_pending',
      'aliceut_outbox_relay_lock_held',
    ]);
  });

  it('should report the outbox gauges from the registered relay, age converted to seconds', async () => {
    const { metrics, state } = build();
    state.registerRelay({ lockHeld: () => true, backlog: () => Promise.resolve(BACKLOG) });

    const { body } = await metrics.render();

    expect(body).toMatch(/^aliceut_outbox_pending 12$/m);
    expect(body).toMatch(/^aliceut_outbox_oldest_pending_age_seconds 4\.5$/m);
    expect(body).toMatch(/^aliceut_outbox_failed 2$/m);
    expect(body).toMatch(/^aliceut_outbox_relay_lock_held 1$/m);
  });

  it('should report lock_held 0 when the relay does not hold the lock', async () => {
    const { metrics, state } = build();
    state.registerRelay({ lockHeld: () => false, backlog: () => Promise.resolve(BACKLOG) });

    expect((await metrics.render()).body).toMatch(/^aliceut_outbox_relay_lock_held 0$/m);
  });

  it('should report NOTHING for the outbox gauges before the relay registers, not a misleading zero', async () => {
    const { metrics } = build();

    const { body } = await metrics.render();

    expect(body).not.toMatch(/^aliceut_outbox_pending \d/m);
    expect(body).not.toMatch(/^aliceut_outbox_relay_lock_held \d/m);
  });

  it('should read the backlog once per scrape per gauge source, from the registered (memoised) reader', async () => {
    const { metrics, state } = build();
    const backlog = jest.fn().mockResolvedValue(BACKLOG);
    state.registerRelay({ lockHeld: () => true, backlog });

    await metrics.render();

    // Three outbox gauges share the reader the health probe uses; the registered reader is the one
    // place that memoises (OutboxRelay.start), so a scrape adds no query of its own.
    expect(backlog).toHaveBeenCalledTimes(3);
  });

  it('should drop the outbox series, not keep the last value, when the backlog read fails during a scrape', async () => {
    const { metrics, state } = build();
    const backlog = jest.fn().mockResolvedValueOnce(BACKLOG).mockRejectedValue(new Error('db down'));
    state.registerRelay({ lockHeld: () => true, backlog });
    await metrics.render();

    const { body } = await metrics.render();

    expect(body).not.toMatch(/^aliceut_outbox_pending \d/m);
    expect(body).toMatch(/^aliceut_metrics_collect_errors_total [1-9]/m);
  });
});
