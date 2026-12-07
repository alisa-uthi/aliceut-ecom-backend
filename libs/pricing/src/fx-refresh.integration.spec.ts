import { DataSource } from 'typeorm';
import { v5 } from 'uuid';

import { OutboxService, type DomainEvent, type IOutboxService, type TransactionHandle } from '@lib/platform';

import { RefreshFxRatesHandler } from './application/commands/refresh-fx-rates.handler';
import { FX_RATE_EVENT_NAMESPACE } from './domain/fx-rate-events';
import type { FxRateProvider, UsdQuote } from './domain/ports/fx-rate-provider.port';
import { deriveFxPairs, FX_CURRENCIES } from './domain/services/fx-pair-deriver';
import { PricingTypeOrmRepository } from './infrastructure/persistence/pricing.typeorm-repository';
import { startTestDatabase, type TestDatabase } from '../../../tools/test-db';

jest.setTimeout(180_000);

const AS_OF_1 = new Date('2026-12-07T00:00:01.000Z');
const AS_OF_2 = new Date('2026-12-08T00:00:01.000Z');
const RATES = { THB: '33.994279', JPY: '160.72343', SGD: '1.295633' };
const silent = { log: () => undefined, warn: () => undefined, error: () => undefined };

describe('FX refresh (real Postgres, real migrations)', () => {
  let db: TestDatabase;
  let dataSource: DataSource;
  let quote: UsdQuote;
  let outbox: IOutboxService;
  let failOnAppend: number | undefined;
  let handler: RefreshFxRatesHandler;
  let repo: PricingTypeOrmRepository;

  beforeAll(async () => {
    db = await startTestDatabase();
    dataSource = await new DataSource({ type: 'postgres', url: db.url, synchronize: false, entities: [] }).initialize();
    const real = new OutboxService();
    let appended = 0;
    outbox = {
      append: (event: DomainEvent, tx: TransactionHandle) => {
        appended += 1;
        if (failOnAppend !== undefined && appended === failOnAppend) return Promise.reject(new Error('outbox down'));
        return real.append(event, tx);
      },
      // reset between runs through the wrapper below
    };
    const resetAppended = (): void => {
      appended = 0;
    };
    const repository = new PricingTypeOrmRepository(dataSource, outbox);
    repo = repository;
    const provider: FxRateProvider = { fetchUsdQuote: () => Promise.resolve(quote) };
    const inner = new RefreshFxRatesHandler(repository, provider, { fxStaleAfterHours: 24, fxProviderUrl: 'https://x', fxProviderTimeoutMs: 5000, fxMaxMoveFactor: 1.5 }, () => new Date('2026-12-08T06:00:00.000Z'), { setOldestAsOf: () => undefined }, silent);
    handler = new Proxy(inner, {
      get: (target, prop, receiver) => {
        if (prop === 'execute') {
          return (): Promise<unknown> => {
            resetAppended();
            return target.execute();
          };
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
  });

  afterAll(async () => {
    await dataSource.destroy();
    await db.stop();
  });

  beforeEach(async () => {
    failOnAppend = undefined;
    await dataSource.query('DELETE FROM pricing.fx_rate');
    await dataSource.query("DELETE FROM platform.outbox_event WHERE topic = 'fx_rate.updated'");
    quote = { asOf: AS_OF_1, provider: 'exchangerate-api', rates: { ...RATES } };
  });

  const count = async (sql: string): Promise<number> => Number((await dataSource.query<Array<{ n: string }>>(sql))[0]?.n);
  const rows = (): Promise<number> => count('SELECT count(*) AS n FROM pricing.fx_rate');
  const events = (): Promise<number> => count("SELECT count(*) AS n FROM platform.outbox_event WHERE topic = 'fx_rate.updated'");
  const snapshot = (): Promise<unknown[]> => dataSource.query('SELECT * FROM pricing.fx_rate ORDER BY base_currency_code, quote_currency_code');

  it('should write twelve rows and four outbox rows with the expected topic, key and payload', async () => {
    await expect(handler.execute()).resolves.toMatchObject({ outcome: 'UPDATED', pairs: 12 });

    expect(await rows()).toBe(12);
    expect(await events()).toBe(4);
    const thb = await dataSource.query<Array<{ topic: string; key: string; aggregate_id: string; event_version: number; payload: unknown }>>(
      "SELECT topic, key::text AS key, aggregate_id::text AS aggregate_id, event_version, payload FROM platform.outbox_event WHERE topic = 'fx_rate.updated' AND payload->>'base_currency' = 'THB'",
    );
    expect(thb).toHaveLength(1);
    expect(thb[0]).toMatchObject({ topic: 'fx_rate.updated', key: v5('THB', FX_RATE_EVENT_NAMESPACE), aggregate_id: v5('THB', FX_RATE_EVENT_NAMESPACE), event_version: 1 });
    expect(thb[0]?.payload).toEqual({
      base_currency: 'THB',
      rates: [
        { currency_code: 'JPY', rate: '4.72795525', as_of: '2026-12-07T00:00:01.000Z' },
        { currency_code: 'SGD', rate: '0.03811327', as_of: '2026-12-07T00:00:01.000Z' },
        { currency_code: 'USD', rate: '0.02941671', as_of: '2026-12-07T00:00:01.000Z' },
      ],
    });
    const stored = await dataSource.query<Array<{ rate: string; provider: string }>>("SELECT rate, provider FROM pricing.fx_rate WHERE base_currency_code = 'SGD' AND quote_currency_code = 'JPY'");
    expect(stored[0]).toEqual({ rate: '124.05012067', provider: 'exchangerate-api' });
  });

  it('should roll back both tables when the outbox append fails on the third event', async () => {
    failOnAppend = 3;

    await expect(handler.execute()).rejects.toThrow('outbox down');

    expect(await rows()).toBe(0);
    expect(await events()).toBe(0);
  });

  it('should leave the existing rows untouched when a later run fails after the upserts', async () => {
    await handler.execute();
    const before = await snapshot();
    const eventsBefore = await events();
    quote = { ...quote, asOf: AS_OF_2, rates: { THB: '35', JPY: '150', SGD: '1.3' } };
    failOnAppend = 3;

    await expect(handler.execute()).rejects.toThrow('outbox down');

    expect(await snapshot()).toEqual(before);
    expect(await events()).toBe(eventsBefore);
  });

  it('should write nothing on a second run with the same asOf', async () => {
    await handler.execute();
    const before = await snapshot();

    await expect(handler.execute()).resolves.toMatchObject({ outcome: 'UNCHANGED', pairs: 0 });

    expect(await snapshot()).toEqual(before);
    expect(await events()).toBe(4);
  });

  it('should update as_of and updated_at but not created_at for a newer asOf, and add four events', async () => {
    await handler.execute();
    const before = await dataSource.query<Array<{ created_at: Date; updated_at: Date; as_of: Date }>>(
      "SELECT created_at, updated_at, as_of FROM pricing.fx_rate WHERE base_currency_code = 'USD' AND quote_currency_code = 'THB'",
    );
    quote = { ...quote, asOf: AS_OF_2, rates: { THB: '35.5', JPY: '150', SGD: '1.3' } };

    await expect(handler.execute()).resolves.toMatchObject({ outcome: 'UPDATED', pairs: 12 });

    const after = await dataSource.query<Array<{ created_at: Date; updated_at: Date; as_of: Date; rate: string }>>(
      "SELECT created_at, updated_at, as_of, rate FROM pricing.fx_rate WHERE base_currency_code = 'USD' AND quote_currency_code = 'THB'",
    );
    expect(after[0]?.as_of).toEqual(AS_OF_2);
    expect(after[0]?.rate).toBe('35.50000000');
    expect(after[0]?.created_at).toEqual(before[0]?.created_at);
    expect(after[0]!.updated_at.getTime()).toBeGreaterThan(before[0]!.updated_at.getTime());
    expect(await rows()).toBe(12);
    expect(await events()).toBe(8);
  });

  it('should leave the stored rows of an absent currency exactly as they were', async () => {
    await handler.execute();
    const jpyBefore = await dataSource.query("SELECT * FROM pricing.fx_rate WHERE base_currency_code = 'JPY' OR quote_currency_code = 'JPY' ORDER BY 1, 2");
    quote = { asOf: AS_OF_2, provider: 'exchangerate-api', rates: { THB: '35.5', SGD: '1.3' } };

    await expect(handler.execute()).resolves.toMatchObject({ outcome: 'UPDATED', pairs: 6 });

    const jpyAfter = await dataSource.query("SELECT * FROM pricing.fx_rate WHERE base_currency_code = 'JPY' OR quote_currency_code = 'JPY' ORDER BY 1, 2");
    expect(jpyAfter).toEqual(jpyBefore);
    expect(await events()).toBe(4 + 3);
  });

  describe('replaceFxRates called directly, with no job lock and no handler comparison', () => {
    const writeArgs = (asOf: Date): Parameters<PricingTypeOrmRepository['replaceFxRates']> => {
      const { pairs } = deriveFxPairs({ asOf, rates: RATES });
      const events: DomainEvent[] = FX_CURRENCIES.map((base) => ({
        aggregateType: 'fx_rate',
        aggregateId: v5(base, FX_RATE_EVENT_NAMESPACE),
        topic: 'fx_rate.updated',
        eventType: 'fx_rate.updated',
        eventVersion: 1,
        payload: { base_currency: base, rates: [] },
      }));
      return [pairs, asOf, 'exchangerate-api', events];
    };

    it('should let exactly one of two concurrent writes with the same asOf through: twelve rows, four events', async () => {
      const results = await Promise.all([repo.replaceFxRates(...writeArgs(AS_OF_1)), repo.replaceFxRates(...writeArgs(AS_OF_1))]);

      expect(results.filter(Boolean)).toHaveLength(1);
      expect(await rows()).toBe(12);
      expect(await events()).toBe(4);
    });

    it('should write nothing and return false for an older asOf, leaving rows, updated_at and events as they were', async () => {
      await expect(repo.replaceFxRates(...writeArgs(AS_OF_2))).resolves.toBe(true);
      const before = await snapshot();
      const eventsBefore = await events();

      await expect(repo.replaceFxRates(...writeArgs(AS_OF_1))).resolves.toBe(false);

      expect(await snapshot()).toEqual(before);
      expect(await events()).toBe(eventsBefore);
    });
  });
});
