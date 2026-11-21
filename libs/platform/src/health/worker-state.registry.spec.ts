import { HealthService } from './health.service';
import {
  ConsumersProbe,
  NOT_STARTED,
  OutboxRelayProbe,
  SchedulerProbe,
  WorkerStateRegistry,
} from './worker-state.registry';

const NOW = Date.parse('2026-11-21T10:00:00.000Z');
const STALE_MS = 180_000;

describe('worker state probes', () => {
  describe('before anything registers', () => {
    it('should report scheduler, consumers and relay as not started, never healthy', async () => {
      const registry = new WorkerStateRegistry();

      const scheduler = await new SchedulerProbe(registry, STALE_MS, () => NOW).check();
      const consumers = await new ConsumersProbe(registry).check();
      const relay = await new OutboxRelayProbe(registry).check();

      expect(scheduler).toMatchObject({ state: 'down', reason: NOT_STARTED });
      expect(consumers).toMatchObject({ state: 'down', reason: NOT_STARTED });
      expect(relay).toMatchObject({ state: 'down', reason: NOT_STARTED, detail: { lockHeld: false } });
    });

    it('should make the workers report 503-class: scheduler and consumers are fatal', async () => {
      const registry = new WorkerStateRegistry();
      const service = new HealthService(
        [new SchedulerProbe(registry, STALE_MS), new ConsumersProbe(registry), new OutboxRelayProbe(registry)],
        { probeTimeoutMs: 100, totalTimeoutMs: 200 },
      );

      const report = await service.checkAll();

      expect(report.status).toBe('down');
      expect(report.checks['outboxRelay']).toMatchObject({ fatal: false, state: 'down' });
    });
  });

  describe('scheduler', () => {
    it('should be up when the shortest job ticked within the stale window, and report its detail', async () => {
      const registry = new WorkerStateRegistry();
      const tick = new Date(NOW - 60_000);
      registry.registerScheduler({ registeredJobs: () => 14, lastTickAt: () => tick });

      const outcome = await new SchedulerProbe(registry, STALE_MS, () => NOW).check();

      expect(outcome).toEqual({ state: 'up', detail: { registeredJobs: 14, lastTickAt: tick.toISOString() } });
    });

    it('should be down when the last tick is older than WORKERS_SCHEDULER_STALE_MS', async () => {
      const registry = new WorkerStateRegistry();
      registry.registerScheduler({ registeredJobs: () => 14, lastTickAt: () => new Date(NOW - STALE_MS - 1) });

      const outcome = await new SchedulerProbe(registry, STALE_MS, () => NOW).check();

      expect(outcome).toMatchObject({ state: 'down', reason: 'no tick within WORKERS_SCHEDULER_STALE_MS' });
    });

    it('should be down when jobs are registered but none has ticked yet', async () => {
      const registry = new WorkerStateRegistry();
      registry.registerScheduler({ registeredJobs: () => 3, lastTickAt: () => undefined });

      const outcome = await new SchedulerProbe(registry, STALE_MS, () => NOW).check();

      expect(outcome).toMatchObject({ state: 'down', detail: { registeredJobs: 3, lastTickAt: null } });
    });

    it('should be down as not started when the scheduler registered zero jobs', async () => {
      const registry = new WorkerStateRegistry();
      registry.registerScheduler({ registeredJobs: () => 0, lastTickAt: () => undefined });

      expect(await new SchedulerProbe(registry, STALE_MS, () => NOW).check()).toMatchObject({ reason: NOT_STARTED });
    });
  });

  describe('consumers', () => {
    it('should be up when every group holds a partition, and a quiet topic is not a failure', async () => {
      const registry = new WorkerStateRegistry();
      registry.registerConsumerGroup({ group: 'search.product-changed', assignedPartitions: () => 3, lastEventAt: () => undefined });
      registry.registerConsumerGroup({ group: 'platform.audit', assignedPartitions: () => 1, lastEventAt: () => new Date(NOW) });

      const outcome = await new ConsumersProbe(registry).check();

      expect(outcome.state).toBe('up');
      expect(outcome.detail).toEqual({
        groups: [
          { group: 'search.product-changed', assignedPartitions: 3, lastEventAt: null },
          { group: 'platform.audit', assignedPartitions: 1, lastEventAt: new Date(NOW).toISOString() },
        ],
      });
    });

    it('should be down and name the group that holds no partition', async () => {
      const registry = new WorkerStateRegistry();
      registry.registerConsumerGroup({ group: 'ok.group', assignedPartitions: () => 2, lastEventAt: () => undefined });
      registry.registerConsumerGroup({ group: 'stopped.group', assignedPartitions: () => 0, lastEventAt: () => undefined });

      const outcome = await new ConsumersProbe(registry).check();

      expect(outcome).toMatchObject({ state: 'down', reason: 'no partition assigned: stopped.group' });
    });

    it('should replace a group that registers twice instead of duplicating it', () => {
      const registry = new WorkerStateRegistry();
      registry.registerConsumerGroup({ group: 'g', assignedPartitions: () => 0, lastEventAt: () => undefined });
      registry.registerConsumerGroup({ group: 'g', assignedPartitions: () => 1, lastEventAt: () => undefined });

      expect(registry.consumerGroups).toHaveLength(1);
    });
  });

  describe('outbox relay', () => {
    it('should be up with backlog detail when this process holds the lock', async () => {
      const registry = new WorkerStateRegistry();
      registry.registerRelay({ lockHeld: () => true, backlog: () => Promise.resolve({ pendingCount: 0, oldestPendingAgeMs: 0, failedCount: 0, oldestFailedAgeMs: 0 }) });

      const outcome = await new OutboxRelayProbe(registry).check();

      expect(outcome).toEqual({ state: 'up', detail: { lockHeld: true, pendingCount: 0, oldestPendingAgeMs: 0, failedCount: 0, oldestFailedAgeMs: 0 } });
    });

    it('should be down, non-fatal, with the backlog when the lock is not held', async () => {
      const registry = new WorkerStateRegistry();
      registry.registerRelay({
        lockHeld: () => false,
        backlog: () => Promise.resolve({ pendingCount: 1842, oldestPendingAgeMs: 92_000, failedCount: 0, oldestFailedAgeMs: 0 }),
      });
      const probe = new OutboxRelayProbe(registry);

      const outcome = await probe.check();

      expect(probe.fatal).toBe(false);
      expect(outcome).toEqual({
        state: 'down',
        reason: 'advisory lock not held',
        detail: { lockHeld: false, pendingCount: 1842, oldestPendingAgeMs: 92_000 },
      });
    });
  });
});
