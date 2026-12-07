import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { v5 } from 'uuid';

import type { DomainEvent } from '@lib/platform';
import { getCorrelationId } from '@lib/shared';

import { FxProviderError } from '../../domain/errors/pricing-errors';
import { FX_RATE_EVENT_NAMESPACE, FX_RATE_UPDATED_TOPIC } from '../../domain/fx-rate-events';
import { FX_RATE_METRICS, type FxRateMetrics } from '../../domain/ports/fx-rate-metrics.port';
import { FX_RATE_PROVIDER, type FxRateProvider, type UsdQuote } from '../../domain/ports/fx-rate-provider.port';
import { PRICING_REPOSITORY, type IPricingRepository } from '../../domain/repositories/pricing.repository.interface';
import { deriveFxPairs, FX_CURRENCIES, type DerivedPair } from '../../domain/services/fx-pair-deriver';
import { PRICING_CLOCK, PRICING_OPTIONS, type PricingClock, type PricingOptions } from '../pricing.options';

export type RefreshOutcome = 'UPDATED' | 'UNCHANGED' | 'PROVIDER_FAILED';

export interface RefreshFxRatesResult {
  outcome: RefreshOutcome;
  /** Pairs written; 0 unless UPDATED. */
  pairs: number;
  /** Whole hours since the oldest stored rate, null when no rate is stored. */
  staleHours: number | null;
}

/** The three log levels the handler uses; a Nest `Logger` satisfies it. */
export interface RefreshFxRatesLogger {
  log(entry: Record<string, unknown>): void;
  warn(entry: Record<string, unknown>): void;
  error(entry: Record<string, unknown>): void;
}
export const REFRESH_FX_RATES_LOGGER = Symbol('RefreshFxRatesLogger');

const JOB = 'refresh-fx-rates';
const MS_PER_HOUR = 3_600_000;

/**
 * Steps 2 to 5 of the refresh (the scheduler owns the lock and the correlation context). A provider
 * failure never throws out; a database error does.
 */
@Injectable()
export class RefreshFxRatesHandler {
  private readonly logger: RefreshFxRatesLogger;

  constructor(
    @Inject(PRICING_REPOSITORY) private readonly repository: IPricingRepository,
    @Inject(FX_RATE_PROVIDER) private readonly provider: FxRateProvider,
    @Inject(PRICING_OPTIONS) private readonly options: PricingOptions,
    @Inject(PRICING_CLOCK) private readonly clock: PricingClock,
    @Inject(FX_RATE_METRICS) private readonly metrics: FxRateMetrics,
    @Optional() @Inject(REFRESH_FX_RATES_LOGGER) logger?: RefreshFxRatesLogger,
  ) {
    this.logger = logger ?? new Logger(RefreshFxRatesHandler.name);
  }

  async execute(): Promise<RefreshFxRatesResult> {
    let outcome: RefreshOutcome;
    let pairs = 0;
    const quote = await this.fetchQuote();
    if (quote === undefined) {
      outcome = 'PROVIDER_FAILED';
    } else {
      const newest = await this.repository.findNewestFxAsOf();
      if (newest !== null && newest.getTime() === quote.asOf.getTime()) {
        outcome = 'UNCHANGED';
      } else {
        pairs = await this.write(quote);
        outcome = 'UPDATED';
      }
    }
    const staleHours = await this.checkStaleness();
    return { outcome, pairs, staleHours };
  }

  private async fetchQuote(): Promise<UsdQuote | undefined> {
    try {
      return await this.provider.fetchUsdQuote();
    } catch (error) {
      if (!(error instanceof FxProviderError)) throw error;
      this.logger.error({ message: 'FX provider failed', job: JOB, correlationId: getCorrelationId(), context: { reason: error.reason, status: error.status } });
      return undefined;
    }
  }

  private async write(quote: UsdQuote): Promise<number> {
    const { pairs, skipped } = deriveFxPairs(quote);
    if (skipped.length > 0) {
      this.logger.warn({ message: 'FX currencies skipped', job: JOB, correlationId: getCorrelationId(), context: { skipped } });
    }
    const events = FX_CURRENCIES.flatMap((base) => buildEvent(base, pairs, quote.asOf));
    await this.repository.replaceFxRates(pairs, quote.asOf, quote.provider, events);
    return pairs.length;
  }

  private async checkStaleness(): Promise<number | null> {
    const oldest = await this.repository.findOldestFxAsOf();
    if (oldest === null) {
      this.metrics.setAgeSeconds(null);
      return null;
    }
    const ageMs = this.clock().getTime() - oldest.getTime();
    this.metrics.setAgeSeconds(Math.floor(ageMs / 1000));
    const ageHours = Math.floor(ageMs / MS_PER_HOUR);
    if (ageMs > this.options.fxStaleAfterHours * MS_PER_HOUR) {
      this.logger.error({
        message: 'FX rates are stale',
        job: JOB,
        correlationId: getCorrelationId(),
        context: { ageHours, staleAfterHours: this.options.fxStaleAfterHours },
        ageHours,
        staleAfterHours: this.options.fxStaleAfterHours,
      });
    }
    return ageHours;
  }
}

/** One `fx_rate.updated` for a base that has at least one derived quote; none otherwise. */
function buildEvent(base: string, pairs: readonly DerivedPair[], asOf: Date): DomainEvent[] {
  const quotes = pairs.filter((p) => p.base === base).sort((a, b) => (a.quote < b.quote ? -1 : 1));
  if (quotes.length === 0) return [];
  const asOfIso = asOf.toISOString();
  return [
    {
      aggregateType: 'fx_rate',
      aggregateId: v5(base, FX_RATE_EVENT_NAMESPACE),
      topic: FX_RATE_UPDATED_TOPIC,
      eventType: FX_RATE_UPDATED_TOPIC,
      eventVersion: 1,
      payload: { base_currency: base, rates: quotes.map((p) => ({ currency_code: p.quote, rate: p.rate, as_of: asOfIso })) },
    },
  ];
}
