import { Injectable, type OnModuleInit } from '@nestjs/common';

import { MetricsRegistry, WorkerStateRegistry } from '@lib/platform';

const MS_PER_SECOND = 1000;

/**
 * The gauges `workers` owns (api-design/health.md "Metrics"). The outbox and consumer state exists
 * only in this process, so the api exposes none of them.
 *
 * Every value comes from the same registered sources the health probe reads: the relay's memoised
 * backlog (one query per HEALTH_CACHE_MS window, shared with the probe) and the in-process consumer
 * state. A scrape therefore never issues a query of its own. Until the relay or a consumer group
 * registers, the gauges report nothing rather than a misleading zero: an absent series is "not
 * running", a 0 would read as "running and empty".
 *
 * The only label is `consumer_group`, a set fixed by the event catalogue (observability.md 6).
 */
@Injectable()
export class WorkersMetrics implements OnModuleInit {
  constructor(
    private readonly metrics: MetricsRegistry,
    private readonly state: WorkerStateRegistry,
  ) {}

  onModuleInit(): void {
    this.registerOutboxGauges();
    this.registerConsumerGauge();
  }

  private registerOutboxGauges(): void {
    this.metrics.gauge({
      name: 'aliceut_outbox_pending',
      help: "Rows in platform.outbox_event with publication_status = 'PENDING'",
      collect: async (gauge) => {
        const backlog = await this.state.relay?.backlog();
        if (backlog) gauge.set(backlog.pendingCount);
      },
    });
    this.metrics.gauge({
      name: 'aliceut_outbox_oldest_pending_age_seconds',
      help: 'Age in seconds of the oldest PENDING outbox row: the relay lag signal',
      collect: async (gauge) => {
        const backlog = await this.state.relay?.backlog();
        if (backlog) gauge.set(backlog.oldestPendingAgeMs / MS_PER_SECOND);
      },
    });
    this.metrics.gauge({
      name: 'aliceut_outbox_failed',
      help: "Rows in platform.outbox_event with publication_status = 'FAILED'",
      collect: async (gauge) => {
        const backlog = await this.state.relay?.backlog();
        if (backlog) gauge.set(backlog.failedCount);
      },
    });
    this.metrics.gauge({
      name: 'aliceut_outbox_relay_lock_held',
      help: '1 when this process holds the outbox relay advisory lock, 0 otherwise',
      collect: (gauge) => {
        const relay = this.state.relay;
        if (relay) gauge.set(relay.lockHeld() ? 1 : 0);
      },
    });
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
