import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';

import type {
  CurrencyRecord,
  FxRateRecord,
  IPricingRepository,
  OfferPricingRecord,
} from '../../domain/repositories/pricing.repository.interface';
import type { LivePrice } from '../../domain/services/price-resolver';

/**
 * Reads behind the effective price, through explicit SQL on the pricing module's own tables plus the
 * one read of `catalog.offer` the ERD permits (data-model-erd.md section 6). No entity is registered:
 * the schema comes from the raw-SQL migrations alone, and NUMERIC columns arrive as strings.
 */
@Injectable()
export class PricingTypeOrmRepository implements IPricingRepository {
  constructor(private readonly dataSource: DataSource) {}

  async findOffer(offerId: string): Promise<OfferPricingRecord | null> {
    const rows = await this.dataSource.query<Array<{ id: string; status: string; native_currency_code: string }>>(
      'SELECT id, status, native_currency_code FROM catalog.offer WHERE id = $1',
      [offerId],
    );
    const row = rows[0];
    return row === undefined ? null : { offerId: row.id, status: row.status, nativeCurrencyCode: row.native_currency_code };
  }

  async findCurrencies(codes: readonly string[]): Promise<CurrencyRecord[]> {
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

  async findFxRate(baseCurrencyCode: string, quoteCurrencyCode: string): Promise<FxRateRecord | null> {
    const rows = await this.dataSource.query<Array<{ rate: string; as_of: Date }>>(
      'SELECT rate, as_of FROM pricing.fx_rate WHERE base_currency_code = $1 AND quote_currency_code = $2',
      [baseCurrencyCode, quoteCurrencyCode],
    );
    const row = rows[0];
    return row === undefined ? null : { rate: row.rate, asOf: row.as_of };
  }
}
