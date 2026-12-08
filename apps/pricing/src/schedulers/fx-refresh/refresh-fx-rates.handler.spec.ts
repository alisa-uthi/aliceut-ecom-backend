import { v5 } from 'uuid';

import type { DomainEvent } from '@lib/platform';

import { FX_RATE_EVENT_NAMESPACE } from './fx-rate-events';
import type { FxRateProvider, UsdQuote } from './fx-rate-provider.port';
import { RefreshFxRatesHandler, type RefreshFxRatesLogger } from './refresh-fx-rates.handler';
import { FxProviderError } from '../../domain/errors/pricing-errors';
import type { FxRateWrite, IPricingRepository } from '../../domain/repositories/pricing.repository.interface';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const NEW_AS_OF = new Date('2026-12-07T00:00:01.000Z');
const OLD_AS_OF = new Date('2026-12-06T00:00:01.000Z');

interface Written {
  pairs: readonly FxRateWrite[];
  asOf: Date;
  provider: string;
  events: readonly DomainEvent[];
}

function build(opts: { quote?: UsdQuote | Error; newest?: Date | null; oldest?: Date | null; staleAfterHours?: number; writeError?: Error; wrote?: boolean; oldestError?: Error; stored?: FxRateWrite[]; maxMove?: number } = {}) {
  const quote = opts.quote ?? { asOf: NEW_AS_OF, provider: 'exchangerate-api', rates: { THB: '33.994279', JPY: '160.72343', SGD: '1.295633' } };
  const written: Written[] = [];
  const gauge: Array<number | null> = [];  // age in seconds at NOW, derived from the as_of the handler publishes
  const logs: Array<{ level: string; entry: Record<string, unknown> }> = [];
  const newest = opts.newest === undefined ? OLD_AS_OF : opts.newest;
  const oldest = opts.oldest === undefined ? OLD_AS_OF : opts.oldest;
  const repository = {
    findNewestFxAsOf: jest.fn((): Promise<Date | null> => Promise.resolve(newest)),
    findStoredRates: jest.fn((): Promise<FxRateWrite[]> => Promise.resolve(opts.stored ?? [])),
    findOldestFxAsOf: jest.fn((): Promise<Date | null> => (opts.oldestError ? Promise.reject(opts.oldestError) : Promise.resolve(oldest))),
    replaceFxRates: jest.fn((pairs: readonly FxRateWrite[], asOf: Date, provider: string, events: readonly DomainEvent[]): Promise<boolean> => {
      if (opts.writeError) return Promise.reject(opts.writeError);
      written.push({ pairs, asOf, provider, events });
      return Promise.resolve(opts.wrote ?? true);
    }),
  } as unknown as IPricingRepository;
  const provider: FxRateProvider = {
    fetchUsdQuote: jest.fn((): Promise<UsdQuote> => (quote instanceof Error ? Promise.reject(quote) : Promise.resolve(quote))),
  };
  const logger: RefreshFxRatesLogger = {
    log: (entry) => logs.push({ level: 'log', entry }),
    warn: (entry) => logs.push({ level: 'warn', entry }),
    error: (entry) => logs.push({ level: 'error', entry }),
  };
  const handler = new RefreshFxRatesHandler(
    repository,
    provider,
    { fxStaleAfterHours: opts.staleAfterHours ?? 24, fxProviderUrl: 'https://x', fxProviderTimeoutMs: 5000, fxMaxMoveFactor: opts.maxMove ?? 1.5 },
    () => NOW,
    { setOldestAsOf: (d) => gauge.push(d === null ? null : Math.floor((NOW.getTime() - d.getTime()) / 1000)) },
    logger,
  );
  return { handler, repository, written, gauge, logs };
}

describe('RefreshFxRatesHandler', () => {
  it('should write twelve pairs and one event per base, with UUIDv5 keys and a stable payload', async () => {
    const { handler, written } = build();

    const result = await handler.execute();

    expect(result).toMatchObject({ outcome: 'UPDATED', pairs: 12 });
    expect(written).toHaveLength(1);
    const run = written[0]!;
    expect(run.pairs).toHaveLength(12);
    expect(run.asOf).toEqual(NEW_AS_OF);
    expect(run.provider).toBe('exchangerate-api');
    expect(run.events.map((e) => e.aggregateId)).toEqual(['USD', 'THB', 'JPY', 'SGD'].map((c) => v5(c, FX_RATE_EVENT_NAMESPACE)));
    const thb = run.events[1]!;
    expect(thb).toMatchObject({ aggregateType: 'fx_rate', topic: 'fx_rate.updated', eventType: 'fx_rate.updated', eventVersion: 1 });
    expect(thb.payload).toEqual({
      base_currency: 'THB',
      rates: [
        { currency_code: 'JPY', rate: '4.72795525', as_of: '2026-12-07T00:00:01.000Z' },
        { currency_code: 'SGD', rate: '0.03811327', as_of: '2026-12-07T00:00:01.000Z' },
        { currency_code: 'USD', rate: '0.02941671', as_of: '2026-12-07T00:00:01.000Z' },
      ],
    });
  });

  it('should drop only the missing currency and the events and pairs that involve it', async () => {
    const { handler, written } = build({ quote: { asOf: NEW_AS_OF, provider: 'p', rates: { THB: '33.994279', SGD: '1.295633' } } });

    const result = await handler.execute();

    expect(result.pairs).toBe(6);
    const run = written[0]!;
    expect(run.events.map((e) => (e.payload as { base_currency: string }).base_currency)).toEqual(['USD', 'THB', 'SGD']);
    for (const event of run.events) {
      expect((event.payload as { rates: Array<{ currency_code: string }> }).rates.map((r) => r.currency_code)).not.toContain('JPY');
    }
  });

  it('should write nothing and return UNCHANGED when the provider asOf equals the stored one', async () => {
    const { handler, written, repository } = build({ newest: NEW_AS_OF, oldest: NEW_AS_OF });

    const result = await handler.execute();

    expect(result.outcome).toBe('UNCHANGED');
    expect(written).toHaveLength(0);
    expect(repository.replaceFxRates).not.toHaveBeenCalled();
  });

  it('should write nothing, warn with fixed fields and return UNCHANGED when the provider asOf is older than the stored one', async () => {
    const { handler, written, repository, logs } = build({ newest: new Date('2026-12-07T06:00:00.000Z') });

    const result = await handler.execute();

    expect(result.outcome).toBe('UNCHANGED');
    expect(written).toHaveLength(0);
    expect(repository.replaceFxRates).not.toHaveBeenCalled();
    const warn = logs.find((l) => l.level === 'warn');
    expect(warn?.entry).toMatchObject({ job: 'refresh-fx-rates', providerAsOf: NEW_AS_OF.toISOString(), storedAsOf: '2026-12-07T06:00:00.000Z' });
  });

  it('should report UNCHANGED with no pairs when the repository found the stored rates already as new in its transaction', async () => {
    const { handler, written } = build({ wrote: false });

    await expect(handler.execute()).resolves.toMatchObject({ outcome: 'UNCHANGED', pairs: 0 });
    expect(written).toHaveLength(1);
  });

  describe('when the write throws', () => {
    const oldest = new Date('2026-12-05T12:00:00.000Z'); // 48 h before NOW

    it('should still log the stale error and set the gauge, then rethrow the original error', async () => {
      const { handler, gauge, logs } = build({ writeError: new Error('numeric overflow'), oldest });

      await expect(handler.execute()).rejects.toThrow('numeric overflow');

      expect(gauge).toEqual([48 * 3600]);
      expect(logs.some((l) => l.level === 'error' && l.entry['message'] === 'FX rates are stale')).toBe(true);
    });

    it('should rethrow the original error and log the failure when the staleness check throws too', async () => {
      const { handler, logs } = build({ writeError: new Error('numeric overflow'), oldestError: new Error('db down') });

      await expect(handler.execute()).rejects.toThrow('numeric overflow');

      const failed = logs.find((l) => l.entry['message'] === 'FX staleness check failed');
      expect(failed?.level).toBe('error');
      expect(failed?.entry).toMatchObject({ job: 'refresh-fx-rates' });
      expect(JSON.stringify(failed?.entry)).not.toContain('db down');
    });

    it('should still let a staleness failure propagate when nothing else failed', async () => {
      const { handler } = build({ oldestError: new Error('db down') });

      await expect(handler.execute()).rejects.toThrow('db down');
    });
  });

  describe('plausibility bound on a rate move', () => {
    const stored = (thb: string): FxRateWrite[] => [
      { base: 'USD', quote: 'THB', rate: thb },
      { base: 'USD', quote: 'JPY', rate: '160.72343000' },
      { base: 'USD', quote: 'SGD', rate: '1.29563300' },
    ];

    it('should reject the whole quote when one rate moved tenfold: nothing written, error logged, PROVIDER_FAILED', async () => {
      const { handler, written, repository, logs } = build({ stored: stored('3.3994279') });

      const result = await handler.execute();

      expect(result).toMatchObject({ outcome: 'PROVIDER_FAILED', pairs: 0 });
      expect(written).toHaveLength(0);
      expect(repository.replaceFxRates).not.toHaveBeenCalled();
      const error = logs.find((l) => l.level === 'error' && l.entry['message'] === 'implausible_rate_move');
      expect(error?.entry).toMatchObject({ job: 'refresh-fx-rates', context: { reason: 'implausible_move', currency: 'THB', stored: '3.3994279', provider: '33.994279' } });
    });

    it('should reject a collapse as well as a spike', async () => {
      const { handler } = build({ stored: stored('339.94279') });

      await expect(handler.execute()).resolves.toMatchObject({ outcome: 'PROVIDER_FAILED' });
    });

    it('should accept a twenty percent move', async () => {
      const { handler, written } = build({ stored: stored('28.328566') });

      await expect(handler.execute()).resolves.toMatchObject({ outcome: 'UPDATED', pairs: 12 });
      expect(written).toHaveLength(1);
    });

    it('should accept anything on a first run, when no row is stored', async () => {
      const { handler } = build({ stored: [], newest: null, oldest: null });

      await expect(handler.execute()).resolves.toMatchObject({ outcome: 'UPDATED' });
    });

    it('should honour the configured factor', async () => {
      const { handler } = build({ stored: stored('28.328566'), maxMove: 1.1 });

      await expect(handler.execute()).resolves.toMatchObject({ outcome: 'PROVIDER_FAILED' });
    });

    it('should still check staleness and set the gauge after a rejected quote', async () => {
      const { handler, gauge, logs } = build({ stored: stored('3.3994279'), oldest: new Date('2026-12-05T12:00:00.000Z') });

      await handler.execute();

      expect(gauge).toEqual([48 * 3600]);
      expect(logs.some((l) => l.entry['message'] === 'FX rates are stale')).toBe(true);
    });
  });

  it('should write when the table is empty', async () => {
    const { handler, written } = build({ newest: null, oldest: null });

    await expect(handler.execute()).resolves.toMatchObject({ outcome: 'UPDATED' });
    expect(written).toHaveLength(1);
  });

  it('should report PROVIDER_FAILED, keep rates, and still check staleness and set the gauge', async () => {
    const oldest = new Date('2026-12-05T12:00:00.000Z'); // 48 h before NOW
    const { handler, written, gauge, logs } = build({ quote: new FxProviderError('rate_limited', 429), oldest });

    const result = await handler.execute();

    expect(result).toEqual({ outcome: 'PROVIDER_FAILED', pairs: 0, staleHours: 48 });
    expect(written).toHaveLength(0);
    expect(gauge).toEqual([48 * 3600]);
    const errors = logs.filter((l) => l.level === 'error').map((l) => l.entry['message']);
    expect(errors).toEqual(expect.arrayContaining(['FX provider failed', 'FX rates are stale']));
  });

  it('should log a stale rate at error with the job, age and threshold', async () => {
    const { handler, logs } = build({ newest: NEW_AS_OF, oldest: new Date('2026-12-06T06:00:00.000Z'), staleAfterHours: 24 });

    await handler.execute();

    const stale = logs.find((l) => l.entry['message'] === 'FX rates are stale');
    expect(stale?.level).toBe('error');
    expect(stale?.entry).toMatchObject({ job: 'refresh-fx-rates', ageHours: 30, staleAfterHours: 24 });
  });

  it('should not log stale when the oldest rate is within the threshold', async () => {
    const { handler, logs, gauge } = build({ newest: NEW_AS_OF, oldest: new Date('2026-12-07T00:00:00.000Z') });

    await handler.execute();

    expect(logs.some((l) => l.entry['message'] === 'FX rates are stale')).toBe(false);
    expect(gauge).toEqual([12 * 3600]);
  });

  it('should set the gauge to null when no row exists', async () => {
    const { handler, gauge } = build({ quote: new FxProviderError('timeout'), newest: null, oldest: null });

    await expect(handler.execute()).resolves.toEqual({ outcome: 'PROVIDER_FAILED', pairs: 0, staleHours: null });
    expect(gauge).toEqual([null]);
  });

  it('should let a database error propagate', async () => {
    const { handler } = build({ writeError: new Error('connection lost') });

    await expect(handler.execute()).rejects.toThrow('connection lost');
  });

  it('should rethrow an error that is not a provider error', async () => {
    const { handler } = build({ quote: new TypeError('bug') });

    await expect(handler.execute()).rejects.toThrow('bug');
  });
});
