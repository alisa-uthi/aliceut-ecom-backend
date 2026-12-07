import { MetricsRegistry } from '@lib/platform';

import { FX_RATE_AGE_METRIC, PrometheusFxRateMetrics } from './fx-rate-metrics';

describe('PrometheusFxRateMetrics', () => {
  it('should expose the age on the shared registry, and drop the series for null', async () => {
    const registry = new MetricsRegistry();
    const metrics = new PrometheusFxRateMetrics(registry);

    metrics.setAgeSeconds(90_000);
    expect((await registry.render()).body).toContain(`${FX_RATE_AGE_METRIC} 90000`);

    metrics.setAgeSeconds(null);
    expect((await registry.render()).body).not.toMatch(new RegExp(`^${FX_RATE_AGE_METRIC} `, 'm'));
  });
});
