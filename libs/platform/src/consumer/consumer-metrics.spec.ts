import { ConsumerMetrics } from './consumer-metrics';
import { WorkerStateRegistry } from '../health/worker-state.registry';
import { MetricsRegistry } from '../metrics/metrics.registry';


function build(): { metrics: MetricsRegistry; state: WorkerStateRegistry } {
  const metrics = new MetricsRegistry();
  const state = new WorkerStateRegistry();
  new ConsumerMetrics(metrics, state).onModuleInit();
  return { metrics, state };
}

describe('ConsumerMetrics', () => {
  it('should register exactly the consumer gauge, and no outbox gauge', () => {
    const { metrics } = build();

    expect(metrics.names().sort()).toEqual(['aliceut_consumer_assigned_partitions']);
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
      state.registerConsumerGroup({ group: 'g', assignedPartitions: () => 1, lastEventAt: () => undefined });

      const { body } = await metrics.render();
      const labelNames = new Set([...body.matchAll(/^aliceut_consumer\w*\{([^}]*)\}/gm)].flatMap((m) => (m[1] ?? '').split(',').map((p) => p.split('=')[0])));

      expect([...labelNames]).toEqual(['consumer_group']);
    });
  });
});
