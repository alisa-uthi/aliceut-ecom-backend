import { MetricsRegistry, WorkerStateRegistry, type RelayBacklog } from '@lib/platform';

import { WorkersMetrics } from './workers-metrics';

const BACKLOG: RelayBacklog = { pendingCount: 12, oldestPendingAgeMs: 4500, failedCount: 2, oldestFailedAgeMs: 90_000 };

function build(): { metrics: MetricsRegistry; state: WorkerStateRegistry } {
  const metrics = new MetricsRegistry();
  const state = new WorkerStateRegistry();
  new WorkersMetrics(metrics, state).onModuleInit();
  return { metrics, state };
}

describe('WorkersMetrics', () => {
  it('should register exactly the five gauges health.md names, and no more', () => {
    const { metrics } = build();

    // The collect-error counter is the registry's own, not one of these five.
    expect(metrics.names().sort()).toEqual([
      'aliceut_consumer_assigned_partitions',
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

  describe('aliceut_consumer_assigned_partitions', () => {
    it('should be labelled by consumer_group only, one series per registered group', async () => {
      const { metrics, state } = build();
      state.registerConsumerGroup({ group: 'notification.order-summary', assignedPartitions: () => 2, lastEventAt: () => undefined });
      state.registerConsumerGroup({ group: 'platform.audit', assignedPartitions: () => 0, lastEventAt: () => undefined });

      const { body } = await metrics.render();
      const series = body.split('\n').filter((l) => l.startsWith('aliceut_consumer_assigned_partitions{'));

      expect(series.sort()).toEqual([
        'aliceut_consumer_assigned_partitions{consumer_group="notification.order-summary"} 2',
        'aliceut_consumer_assigned_partitions{consumer_group="platform.audit"} 0',
      ]);
    });

    it('should report 0 for a registered group that holds no partition: the stopped-consumer signal', async () => {
      const { metrics, state } = build();
      state.registerConsumerGroup({ group: 'g', assignedPartitions: () => 0, lastEventAt: () => undefined });

      expect((await metrics.render()).body).toContain('{consumer_group="g"} 0');
    });

    it('should not keep the series of a group that is no longer registered', async () => {
      const { metrics, state } = build();
      state.registerConsumerGroup({ group: 'g', assignedPartitions: () => 1, lastEventAt: () => undefined });
      await metrics.render();
      (state as unknown as { consumerSources: Map<string, unknown> }).consumerSources.clear();

      expect((await metrics.render()).body).not.toContain('consumer_group="g"');
    });

    it('should never put an entity id on any series: the only label names are consumer_group', async () => {
      const { metrics, state } = build();
      state.registerRelay({ lockHeld: () => true, backlog: () => Promise.resolve(BACKLOG) });
      state.registerConsumerGroup({ group: 'g', assignedPartitions: () => 1, lastEventAt: () => undefined });

      const { body } = await metrics.render();
      const labelNames = new Set([...body.matchAll(/^aliceut_(?:outbox|consumer)\w*\{([^}]*)\}/gm)].flatMap((m) => (m[1] ?? '').split(',').map((p) => p.split('=')[0])));

      expect([...labelNames]).toEqual(['consumer_group']);
    });
  });
});
