import { Injectable, type OnModuleInit } from '@nestjs/common';

import { MetricsRegistry, WorkerStateRegistry } from '@lib/platform';

const MS_PER_SECOND = 1000;

/**
 * The gauges the outbox-relay process owns (api-design/health.md "Metrics"). The outbox state exists only in this
 * process, so no other process exposes it.
 *
 * Every value comes from the same registered source the health probe reads: the relay's memoised backlog (one query
 * per HEALTH_CACHE_MS window, shared with the probe). A scrape therefore never issues a query of its own. Until the
 * relay registers, the gauges report nothing rather than a misleading zero: an absent series is "not running", a 0
 * would read as "running and empty".
 */
@Injectable()
export class OutboxRelayMetrics implements OnModuleInit {
  constructor(
    private readonly metrics: MetricsRegistry,
    private readonly state: WorkerStateRegistry,
  ) {}

  onModuleInit(): void {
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
}
