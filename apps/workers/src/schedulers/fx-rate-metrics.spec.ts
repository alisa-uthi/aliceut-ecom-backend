import { MetricsRegistry } from '@lib/platform';

import { FX_RATE_AGE_METRIC, FX_RATE_AS_OF_METRIC, PrometheusFxRateMetrics } from './fx-rate-metrics';

const line = (body: string, name: string): string | undefined => body.split(/\r?\n/).find((l) => l.startsWith(`${name} `));

describe('PrometheusFxRateMetrics', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should expose the oldest as_of in epoch seconds and an age that keeps growing between runs', async () => {
    const registry = new MetricsRegistry();
    const metrics = new PrometheusFxRateMetrics(registry);
    const asOf = new Date('2026-12-07T00:00:00.000Z');
    const asOfSeconds = asOf.getTime() / 1000;

    metrics.setOldestAsOf(asOf);
    jest.spyOn(Date, 'now').mockReturnValue(asOf.getTime() + 90_000 * 1000);
    const first = (await registry.render()).body;
    expect(line(first, FX_RATE_AS_OF_METRIC)).toBe(`${FX_RATE_AS_OF_METRIC} ${asOfSeconds}`);
    expect(line(first, FX_RATE_AGE_METRIC)).toBe(`${FX_RATE_AGE_METRIC} 90000`);

    jest.spyOn(Date, 'now').mockReturnValue(asOf.getTime() + 100_000 * 1000);
    expect(line((await registry.render()).body, FX_RATE_AGE_METRIC)).toBe(`${FX_RATE_AGE_METRIC} 100000`);
  });

  it('should drop both series when no row exists', async () => {
    const registry = new MetricsRegistry();
    const metrics = new PrometheusFxRateMetrics(registry);
    metrics.setOldestAsOf(new Date('2026-12-07T00:00:00.000Z'));

    metrics.setOldestAsOf(null);

    const body = (await registry.render()).body;
    expect(line(body, FX_RATE_AS_OF_METRIC)).toBeUndefined();
    expect(line(body, FX_RATE_AGE_METRIC)).toBeUndefined();
  });
});
