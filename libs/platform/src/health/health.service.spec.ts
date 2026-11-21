import { HealthService } from './health.service';
import type { DependencyProbe, ProbeOutcome } from './health.types';

const OPTIONS = { probeTimeoutMs: 50, totalTimeoutMs: 200, cacheMs: 0 };

function fake(
  name: string,
  fatal: boolean,
  behaviour: (signal: AbortSignal) => Promise<ProbeOutcome | undefined>,
): DependencyProbe {
  return { name, fatal, check: behaviour };
}

const up = (name: string, fatal: boolean): DependencyProbe => fake(name, fatal, () => Promise.resolve(undefined));
const failing = (name: string, fatal: boolean, error: unknown): DependencyProbe =>
  fake(name, fatal, () => Promise.reject(error instanceof Error ? error : new Error(String(error))));
const hanging = (name: string, fatal: boolean): DependencyProbe => fake(name, fatal, () => new Promise<never>(() => undefined));

describe('HealthService', () => {
  describe('checkAll', () => {
    it('should report ok when every probe is up', async () => {
      const service = new HealthService([up('postgres', true), up('mongodb', false)], OPTIONS);

      const report = await service.checkAll();

      expect(report).toEqual({
        status: 'ok',
        checks: { postgres: { state: 'up', fatal: true }, mongodb: { state: 'up', fatal: false } },
      });
    });

    it('should report degraded, with the reason, when only a non-fatal probe is down', async () => {
      const refused = Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:9200'), { code: 'ECONNREFUSED', syscall: 'connect' });
      const service = new HealthService([up('postgres', true), failing('elasticsearch', false, refused)], OPTIONS);

      const report = await service.checkAll();

      expect(report.status).toBe('degraded');
      expect(report.checks['elasticsearch']).toEqual({ state: 'down', fatal: false, reason: 'connect ECONNREFUSED' });
    });

    it('should report down when a fatal probe is down, even if a non-fatal one is up', async () => {
      const service = new HealthService([failing('postgres', true, new Error('boom')), up('minio', false)], OPTIONS);

      const report = await service.checkAll();

      expect(report.status).toBe('down');
      expect(report.checks['postgres']).toMatchObject({ state: 'down', fatal: true });
    });

    it('should mark a probe that exceeds its timeout down with reason timeout, without waiting for it', async () => {
      const service = new HealthService([up('postgres', true), hanging('kafka', false)], OPTIONS);
      const started = Date.now();

      const report = await service.checkAll();

      expect(report.checks['kafka']).toEqual({ state: 'down', fatal: false, reason: 'timeout' });
      expect(report.status).toBe('degraded');
      expect(Date.now() - started).toBeLessThan(OPTIONS.totalTimeoutMs);
    });

    it('should abort the signal handed to a probe that times out', async () => {
      let received: AbortSignal | undefined;
      const probe = fake('redis', true, (signal) => {
        received = signal;
        return new Promise<never>(() => undefined);
      });

      await new HealthService([probe], OPTIONS).checkAll();

      expect(received?.aborted).toBe(true);
    });

    it('should run probes in parallel, so total latency is the slowest probe and not the sum', async () => {
      const slow = (name: string): DependencyProbe =>
        fake(name, false, () => new Promise((resolve) => setTimeout(() => resolve(undefined), 30)));
      const service = new HealthService([slow('a'), slow('b'), slow('c'), slow('d')], { probeTimeoutMs: 500, totalTimeoutMs: 1000 });
      const started = Date.now();

      await service.checkAll();

      expect(Date.now() - started).toBeLessThan(100);
    });

    it('should cap the overall budget below the per-probe timeout when the total is shorter', async () => {
      const service = new HealthService([hanging('kafka', false)], { probeTimeoutMs: 5000, totalTimeoutMs: 40 });
      const started = Date.now();

      const report = await service.checkAll();

      expect(report.checks['kafka']?.reason).toBe('timeout');
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it('should merge probe detail into the check and truncate an over-long reason to 200 characters', async () => {
      const probe = fake('outboxRelay', false, () =>
        Promise.resolve({ state: 'down', reason: 'x'.repeat(500), detail: { lockHeld: false, pendingCount: 7 } }),
      );

      const report = await new HealthService([probe], OPTIONS).checkAll();

      expect(report.checks['outboxRelay']).toMatchObject({ state: 'down', fatal: false, lockHeld: false, pendingCount: 7 });
      expect(report.checks['outboxRelay']?.reason).toHaveLength(200);
    });

    it('should never put a connection string or credential in a reason', async () => {
      const leaky = new Error('password authentication failed for user "aliceut_app" at postgres://aliceut_app:s3cret@db:5432/aliceut');
      const service = new HealthService([failing('postgres', true, leaky)], OPTIONS);

      const report = await service.checkAll();
      const serialised = JSON.stringify(report);

      expect(serialised).not.toContain('s3cret');
      expect(serialised).not.toContain('postgres://');
      expect(serialised).not.toContain('aliceut_app');
    });
  });

  describe('onApplicationShutdown', () => {
    it('should close every probe that can be closed, even when one close fails', async () => {
      const closeA = jest.fn().mockRejectedValue(new Error('x'));
      const closeB = jest.fn().mockResolvedValue(undefined);
      const service = new HealthService(
        [{ ...up('a', true), close: closeA }, { ...up('b', false), close: closeB }, up('c', false)],
        OPTIONS,
      );

      await expect(service.onApplicationShutdown()).resolves.toBeUndefined();

      expect(closeA).toHaveBeenCalledTimes(1);
      expect(closeB).toHaveBeenCalledTimes(1);
    });
  });
});
