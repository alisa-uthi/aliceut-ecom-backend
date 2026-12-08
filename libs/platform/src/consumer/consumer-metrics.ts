import { Injectable, type OnModuleInit } from '@nestjs/common';

import { WorkerStateRegistry } from '../health/worker-state.registry';
import { MetricsRegistry } from '../metrics/metrics.registry';

/**
 * The gauge a consumer process owns (api-design/health.md "Metrics"). The consumer state exists only in this
 * process, so the api exposes none of it. The outbox gauges moved with the relay to `apps/outbox-relay`.
 *
 * The value comes from the same in-process consumer state the health probe reads, so a scrape never issues a
 * query of its own.
 *
 * The only label is `consumer_group`, a set fixed by the event catalogue (observability.md 6).
 */
@Injectable()
export class ConsumerMetrics implements OnModuleInit {
  constructor(
    private readonly metrics: MetricsRegistry,
    private readonly state: WorkerStateRegistry,
  ) {}

  onModuleInit(): void {
    this.registerConsumerGauge();
  }

  private registerConsumerGauge(): void {
    this.metrics.gauge({
      name: 'aliceut_consumer_assigned_partitions',
      help: 'Partitions assigned to a consumer group; 0 is the stopped-consumer signal',
      labelNames: ['consumer_group'],
      collect: (gauge) => {
        // A group that stopped registering must not keep its last series forever.
        gauge.reset();
        for (const group of this.state.consumerGroups) {
          gauge.set({ consumer_group: group.group }, group.assignedPartitions());
        }
      },
    });
  }
}
