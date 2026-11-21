import { COLLECT_TIMEOUT_MS, MetricLabelError, MetricsRegistry } from './metrics.registry';

describe('MetricsRegistry', () => {
  describe('exposition format', () => {
    it('should render a gauge as Prometheus text with its HELP and TYPE lines', async () => {
      const metrics = new MetricsRegistry();
      metrics.gauge({ name: 'aliceut_outbox_pending', help: 'Rows pending' }).set(7);

      const { body, contentType } = await metrics.render();

      expect(contentType).toMatch(/^text\/plain;.*version=0\.0\.4/);
      expect(body).toContain('# HELP aliceut_outbox_pending Rows pending');
      expect(body).toContain('# TYPE aliceut_outbox_pending gauge');
      expect(body).toMatch(/^aliceut_outbox_pending 7$/m);
    });

    it('should render a labelled gauge with the consumer_group label', async () => {
      const metrics = new MetricsRegistry();
      const gauge = metrics.gauge({ name: 'aliceut_consumer_assigned_partitions', help: 'p', labelNames: ['consumer_group'] });
      gauge.set({ consumer_group: 'notification.order-summary' }, 3);
      gauge.set({ consumer_group: 'platform.audit' }, 0);

      const { body } = await metrics.render();

      expect(body).toContain('aliceut_consumer_assigned_partitions{consumer_group="notification.order-summary"} 3');
      expect(body).toContain('aliceut_consumer_assigned_partitions{consumer_group="platform.audit"} 0');
    });

    it('should prefix the default process metrics with aliceut_ and nothing else', async () => {
      const metrics = new MetricsRegistry();
      metrics.enableDefaultMetrics();
      metrics.enableDefaultMetrics(); // idempotent: a second call must not throw on a duplicate registration

      const { body } = await metrics.render();
      const names = [...body.matchAll(/^# TYPE (\S+) /gm)].map((m) => m[1] ?? '');

      expect(names.length).toBeGreaterThan(5);
      expect(names.every((n) => n.startsWith('aliceut_'))).toBe(true);
      expect(names).toContain('aliceut_process_cpu_user_seconds_total');
    });

    it('should serve only the collect-error counter, at 0, when nothing else is registered', async () => {
      const { status, body, contentType } = await new MetricsRegistry().render();

      expect(status).toBe(200);
      expect(contentType).toContain('text/plain');
      expect([...body.matchAll(/^# TYPE (\S+) (\S+)/gm)].map((m) => `${m[1]} ${m[2]}`)).toEqual([
        'aliceut_metrics_collect_errors_total counter',
      ]);
      expect(body).toMatch(/^aliceut_metrics_collect_errors_total 0$/m);
    });
  });

  describe('naming and cardinality guard (observability.md 6)', () => {
    it('should refuse a metric without the aliceut_ prefix', () => {
      expect(() => new MetricsRegistry().gauge({ name: 'outbox_pending', help: 'x' })).toThrow(MetricLabelError);
    });

    it.each(['user_id', 'order_id', 'offer_id', 'product_id', 'correlation_id', 'topic', 'consumerGroup'])(
      'should refuse the unbounded or unknown label %s',
      (label) => {
        const register = (): unknown => new MetricsRegistry().gauge({ name: 'aliceut_x', help: 'x', labelNames: [label] });

        expect(register).toThrow(/only allowed label is consumer_group/);
      },
    );

    it('should accept exactly the consumer_group label', () => {
      expect(() => new MetricsRegistry().gauge({ name: 'aliceut_x', help: 'x', labelNames: ['consumer_group'] })).not.toThrow();
    });

    it('should refuse a duplicate registration instead of silently replacing a series', () => {
      const metrics = new MetricsRegistry();
      metrics.gauge({ name: 'aliceut_x', help: 'x' });

      expect(() => metrics.gauge({ name: 'aliceut_x', help: 'x' })).toThrow(/already registered/);
    });
  });

  describe('collect callbacks (a scrape never throws and never hangs)', () => {
    it('should call collect on every render to refresh the value', async () => {
      const metrics = new MetricsRegistry();
      let n = 0;
      metrics.gauge({ name: 'aliceut_x', help: 'x', collect: (g) => g.set(++n) });

      await metrics.render();
      const second = await metrics.render();

      expect(second.body).toMatch(/^aliceut_x 2$/m);
    });

    it('should REMOVE the series when collect rejects, not keep the last value, and still serve every other metric', async () => {
      const metrics = new MetricsRegistry();
      let fail = false;
      metrics.gauge({
        name: 'aliceut_flaky',
        help: 'x',
        collect: (g) => {
          if (fail) return Promise.reject(new Error('db down'));
          g.set(5);
          return Promise.resolve();
        },
      });
      metrics.gauge({ name: 'aliceut_stable', help: 'x' }).set(1);
      expect((await metrics.render()).body).toMatch(/^aliceut_flaky 5$/m);
      fail = true;

      const { status, body } = await metrics.render();

      expect(status).toBe(200);
      expect(body).not.toMatch(/^aliceut_flaky \d/m); // absent: a stale 5 would read as healthy while the source is down
      expect(body).toMatch(/^aliceut_stable 1$/m);
    });

    it('should bring the series back as soon as collect succeeds again', async () => {
      const metrics = new MetricsRegistry();
      let fail = true;
      metrics.gauge({
        name: 'aliceut_flaky',
        help: 'x',
        collect: (g) => {
          if (fail) return Promise.reject(new Error('db down'));
          g.set(9);
          return Promise.resolve();
        },
      });
      expect((await metrics.render()).body).not.toMatch(/^aliceut_flaky \d/m);
      fail = false;

      expect((await metrics.render()).body).toMatch(/^aliceut_flaky 9$/m);
    });

    it('should remove every series of a LABELLED gauge when its collect fails', async () => {
      const metrics = new MetricsRegistry();
      let fail = false;
      metrics.gauge({
        name: 'aliceut_consumer_assigned_partitions',
        help: 'x',
        labelNames: ['consumer_group'],
        collect: (g) => {
          if (fail) return Promise.reject(new Error('boom'));
          g.set({ consumer_group: 'a' }, 2);
          return Promise.resolve();
        },
      });
      expect((await metrics.render()).body).toContain('{consumer_group="a"} 2');
      fail = true;

      expect((await metrics.render()).body).not.toContain('consumer_group="a"');
    });

    it('should count each failed or timed-out collect in aliceut_metrics_collect_errors_total, which has no labels', async () => {
      const metrics = new MetricsRegistry();
      metrics.gauge({ name: 'aliceut_a', help: 'x', collect: () => Promise.reject(new Error('1')) });
      metrics.gauge({ name: 'aliceut_b', help: 'x', collect: () => Promise.reject(new Error('2')) });
      metrics.gauge({ name: 'aliceut_ok', help: 'x', collect: (g) => g.set(1) });

      await metrics.render();
      const { body } = await metrics.render();

      expect(body).toMatch(/^aliceut_metrics_collect_errors_total 4$/m); // 2 failing gauges x 2 scrapes
      expect(body).not.toMatch(/aliceut_metrics_collect_errors_total\{/);
    });

    it('should not count a collect that succeeds', async () => {
      const metrics = new MetricsRegistry();
      metrics.gauge({ name: 'aliceut_ok', help: 'x', collect: (g) => g.set(1) });

      expect((await metrics.render()).body).toMatch(/^aliceut_metrics_collect_errors_total 0$/m);
    });

    it('should omit the series, not report 0, when collect has never succeeded', async () => {
      const metrics = new MetricsRegistry();
      metrics.gauge({ name: 'aliceut_never', help: 'x', collect: () => Promise.reject(new Error('down')) });

      const { body } = await metrics.render();

      expect(body).not.toMatch(/^aliceut_never \d/m);
    });

    it('should abandon a collect that hangs, within the deadline, drop its series and count the timeout', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const metrics = new MetricsRegistry();
        metrics.gauge({ name: 'aliceut_slow', help: 'x', collect: () => new Promise<void>(() => undefined) });

        const rendering = metrics.render();
        await jest.advanceTimersByTimeAsync(COLLECT_TIMEOUT_MS + 10);

        const { status, body } = await rendering;
        expect(status).toBe(200);
        expect(body).not.toMatch(/^aliceut_slow \d/m);
        expect(body).toMatch(/^aliceut_metrics_collect_errors_total 1$/m);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should answer status 500, not an empty 200, when the exposition itself fails, and never throw', async () => {
      const metrics = new MetricsRegistry();
      const registry = (metrics as unknown as { registry: { metrics: () => Promise<string> } }).registry;
      jest.spyOn(registry, 'metrics').mockRejectedValue(new Error('boom'));

      const out = await metrics.render();

      expect(out.status).toBe(500);
      expect(out.body).not.toContain('boom'); // the failure detail is logged, never served
    });
  });
});
