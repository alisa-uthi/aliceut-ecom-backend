import { Inject, Injectable } from '@nestjs/common';
import { DataSource, type EntityManager } from 'typeorm';

import { OUTBOX_SERVICE, type DomainEvent, type IOutboxService } from '@lib/platform';

import type {
  CurrencyRecord,
  FxRateRecord,
  FxRateWrite,
  IPricingRepository,
  OfferLivePrice,
  OfferPricingRecord,
} from '../domain/repositories/pricing.repository.interface';
import type { LivePrice } from '../domain/services/price-resolver';

const CURRENCY_CACHE_TTL_MS = 5 * 60_000;

/**
 * Reads behind the effective price, through explicit SQL on the pricing module's own tables plus the
 * one read of `catalog.offer` the ERD permits (data-model-erd.md section 6). No entity is registered:
 * the schema comes from the raw-SQL migrations alone, and NUMERIC columns arrive as strings.
 */
@Injectable()
export class PricingTypeOrmRepository implements IPricingRepository {
  constructor(
    private readonly dataSource: DataSource,
    @Inject(OUTBOX_SERVICE) private readonly outbox: IOutboxService,
  ) {}

  async findOffer(offerId: string): Promise<OfferPricingRecord | null> {
    const rows = await this.dataSource.query<Array<{ id: string; status: string; native_currency_code: string }>>(
      'SELECT id, status, native_currency_code FROM catalog.offer WHERE id = $1',
      [offerId],
    );
    const row = rows[0];
    return row === undefined ? null : { offerId: row.id, status: row.status, nativeCurrencyCode: row.native_currency_code };
  }

  /** Reference data that changes by migration only: cached per code set for 5 minutes, one in-flight query shared. */
  private readonly currencyCache = new Map<string, { expires: number; rows: Promise<CurrencyRecord[]> }>();

  findCurrencies(codes: readonly string[]): Promise<CurrencyRecord[]> {
    const key = [...codes].sort().join(',');
    const hit = this.currencyCache.get(key);
    if (hit !== undefined && hit.expires > Date.now()) {
      return hit.rows;
    }
    const rows = this.queryCurrencies(codes);
    this.currencyCache.set(key, { expires: Date.now() + CURRENCY_CACHE_TTL_MS, rows });
    // A failed read must not be served for five minutes.
    rows.catch(() => this.currencyCache.delete(key));
    return rows;
  }

  private async queryCurrencies(codes: readonly string[]): Promise<CurrencyRecord[]> {
    const rows = await this.dataSource.query<Array<{ code: string; minor_unit_scale: number; is_seller_price_allowed: boolean }>>(
      'SELECT code, minor_unit_scale, is_seller_price_allowed FROM pricing.currency WHERE code = ANY($1::char(3)[])',
      [[...codes]],
    );
    return rows.map((r) => ({ code: r.code, minorUnitScale: r.minor_unit_scale, isSellerPriceAllowed: r.is_seller_price_allowed }));
  }

  async findLivePrices(offerId: string): Promise<LivePrice[]> {
    const rows = await this.dataSource.query<Array<{ price_type: string; amount: string; starts_at: Date | null; ends_at: Date | null }>>(
      'SELECT price_type, amount, starts_at, ends_at FROM pricing.offer_price WHERE offer_id = $1 AND inactive_at IS NULL',
      [offerId],
    );
    return rows.map((r) => ({ priceType: r.price_type, amount: r.amount, startsAt: r.starts_at, endsAt: r.ends_at }));
  }

  async findLivePricesForOffers(offerIds: readonly string[]): Promise<OfferLivePrice[]> {
    if (offerIds.length === 0) {
      return [];
    }
    const rows = await this.dataSource.query<Array<{ offer_id: string; price_type: string; amount: string; starts_at: Date | null; ends_at: Date | null }>>(
      'SELECT offer_id, price_type, amount, starts_at, ends_at FROM pricing.offer_price WHERE offer_id = ANY($1::uuid[]) AND inactive_at IS NULL',
      [[...offerIds]],
    );
    return rows.map((r) => ({ offerId: r.offer_id, priceType: r.price_type, amount: r.amount, startsAt: r.starts_at, endsAt: r.ends_at }));
  }

  async findFxRate(baseCurrencyCode: string, quoteCurrencyCode: string): Promise<FxRateRecord | null> {
    const rows = await this.dataSource.query<Array<{ rate: string; as_of: Date }>>(
      'SELECT rate, as_of FROM pricing.fx_rate WHERE base_currency_code = $1 AND quote_currency_code = $2',
      [baseCurrencyCode, quoteCurrencyCode],
    );
    const row = rows[0];
    return row === undefined ? null : { rate: row.rate, asOf: row.as_of };
  }

  async findFxRatesToQuote(baseCurrencyCodes: readonly string[], quoteCurrencyCode: string): Promise<Map<string, FxRateRecord>> {
    if (baseCurrencyCodes.length === 0) {
      return new Map();
    }
    const rows = await this.dataSource.query<Array<{ base_currency_code: string; rate: string; as_of: Date }>>(
      'SELECT base_currency_code, rate, as_of FROM pricing.fx_rate WHERE base_currency_code = ANY($1::char(3)[]) AND quote_currency_code = $2',
      [[...baseCurrencyCodes], quoteCurrencyCode],
    );
    return new Map(rows.map((r) => [r.base_currency_code, { rate: r.rate, asOf: r.as_of }]));
  }

  async findOldestFxAsOf(): Promise<Date | null> {
    const rows = await this.dataSource.query<Array<{ as_of: Date | null }>>('SELECT MIN(as_of) AS as_of FROM pricing.fx_rate');
    return rows[0]?.as_of ?? null;
  }

  async findNewestFxAsOf(): Promise<Date | null> {
    const rows = await this.dataSource.query<Array<{ as_of: Date | null }>>('SELECT MAX(as_of) AS as_of FROM pricing.fx_rate');
    return rows[0]?.as_of ?? null;
  }

  async findStoredRates(): Promise<FxRateWrite[]> {
    const rows = await this.dataSource.query<Array<{ base_currency_code: string; quote_currency_code: string; rate: string }>>(
      "SELECT base_currency_code, quote_currency_code, rate FROM pricing.fx_rate WHERE base_currency_code = 'USD'",
    );
    return rows.map((r) => ({ base: r.base_currency_code, quote: r.quote_currency_code, rate: r.rate }));
  }

  async replaceFxRates(pairs: readonly FxRateWrite[], asOf: Date, provider: string, events: readonly DomainEvent[]): Promise<boolean> {
    return this.dataSource.transaction(async (manager: EntityManager) => {
      // ADR-0029: the job lock is not the only guard. The advisory lock serialises writers even on an empty table
      // (no row to lock), and the recheck below runs after it, so a second writer sees the first one's commit.
      await manager.query(LOCK_FX_WRITE);
      const newest = await manager.query<Array<{ as_of: Date | null }>>('SELECT MAX(as_of) AS as_of FROM pricing.fx_rate');
      const stored = newest[0]?.as_of ?? null;
      if (stored !== null && stored.getTime() >= asOf.getTime()) return false;
      for (const pair of pairs) {
        await manager.query(UPSERT_FX_RATE, [pair.base, pair.quote, pair.rate, asOf, provider]);
      }
      for (const event of events) {
        await this.outbox.append(event, manager);
      }
      return true;
    });
  }
}

const LOCK_FX_WRITE = "SELECT pg_advisory_xact_lock(hashtext('refresh-fx-rates:write'))";

/** `created_at` is written on insert only; the conflict branch never names it. The WHERE keeps an older row from overwriting a newer one. */
const UPSERT_FX_RATE = `
  INSERT INTO pricing.fx_rate (base_currency_code, quote_currency_code, rate, as_of, provider, created_at, updated_at)
  VALUES ($1, $2, $3::numeric, $4, $5, now(), now())
  ON CONFLICT (base_currency_code, quote_currency_code) DO UPDATE
    SET rate = EXCLUDED.rate, as_of = EXCLUDED.as_of, provider = EXCLUDED.provider, updated_at = now()
    WHERE pricing.fx_rate.as_of < EXCLUDED.as_of`;
