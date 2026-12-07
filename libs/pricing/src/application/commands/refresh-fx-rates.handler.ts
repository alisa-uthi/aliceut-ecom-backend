import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import Decimal from 'decimal.js';
import { v5 } from 'uuid';

import type { DomainEvent } from '@lib/platform';
import { getCorrelationId } from '@lib/shared';

import { FxProviderError } from '../../domain/errors/pricing-errors';
import { FX_RATE_EVENT_NAMESPACE, FX_RATE_UPDATED_TOPIC } from '../../domain/fx-rate-events';
import { FX_RATE_METRICS, type FxRateMetrics } from '../../domain/ports/fx-rate-metrics.port';
import { FX_RATE_PROVIDER, type FxRateProvider, type UsdQuote } from '../../domain/ports/fx-rate-provider.port';
import { PRICING_REPOSITORY, type IPricingRepository } from '../../domain/repositories/pricing.repository.interface';
import { deriveFxPairs, FX_CURRENCIES, type DerivedPair } from '../../domain/services/fx-pair-deriver';
import { PRICING_CLOCK, PRICING_OPTIONS, type PricingClock, type PricingJobsOptions } from '../pricing.options';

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
    @Inject(PRICING_OPTIONS) private readonly options: PricingJobsOptions,
    @Inject(PRICING_CLOCK) private readonly clock: PricingClock,
    @Inject(FX_RATE_METRICS) private readonly metrics: FxRateMetrics,
    @Optional() @Inject(REFRESH_FX_RATES_LOGGER) logger?: RefreshFxRatesLogger,
  ) {
    this.logger = logger ?? new Logger(RefreshFxRatesHandler.name);
  }

  async execute(): Promise<RefreshFxRatesResult> {
    let run: { outcome: RefreshOutcome; pairs: number } | undefined;
    let staleHours: number | null = null;
    try {
      run = await this.refresh();
    } finally {
      // Runs even when the write threw: a persistent write failure is exactly when the rates go stale.
      staleHours = await this.checkStalenessAfter(run === undefined);
    }
    return { outcome: run.outcome, pairs: run.pairs, staleHours };
  }

  private async refresh(): Promise<{ outcome: RefreshOutcome; pairs: number }> {
    const quote = await this.fetchQuote();
    if (quote === undefined) return { outcome: 'PROVIDER_FAILED', pairs: 0 };
    const newest = await this.repository.findNewestFxAsOf();
    if (newest !== null && quote.asOf.getTime() <= newest.getTime()) {
      // Never go backwards: an older quote is a provider serving a cached body, not news.
      if (quote.asOf.getTime() < newest.getTime()) {
        this.logger.warn({
          message: 'FX provider quote is older than the stored rates',
          job: JOB,
          correlationId: getCorrelationId(),
          providerAsOf: quote.asOf.toISOString(),
          storedAsOf: newest.toISOString(),
        });
      }
      return { outcome: 'UNCHANGED', pairs: 0 };
    }
    if (await this.isImplausible(quote)) return { outcome: 'PROVIDER_FAILED', pairs: 0 };
    const pairs = await this.write(quote);
    return pairs === 0 ? { outcome: 'UNCHANGED', pairs: 0 } : { outcome: 'UPDATED', pairs };
  }

  /** The staleness check must never mask the error that is already propagating; it is logged instead. */
  private async checkStalenessAfter(failing: boolean): Promise<number | null> {
    try {
      return await this.checkStaleness();
    } catch (error) {
      if (!failing) throw error;
      this.logger.error({
        message: 'FX staleness check failed',
        job: JOB,
        correlationId: getCorrelationId(),
        context: { error: error instanceof Error ? error.message : String(error) },
      });
      return null;
    }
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

  /** One implausible move rejects the whole quote: a provider glitch must not reach prices, and half a quote is worse. */
  private async isImplausible(quote: UsdQuote): Promise<boolean> {
    const stored = new Map((await this.repository.findStoredRates()).map((r) => [r.quote, r.rate]));
    if (stored.size === 0) return false;
    const limit = new Decimal(this.options.fxMaxMoveFactor);
    for (const [code, raw] of Object.entries(quote.rates)) {
      const old = stored.get(code);
      if (old === undefined) continue;
      const next = new Decimal(raw);
      const prev = new Decimal(old);
      if (prev.lte(0) || next.lte(0)) continue;
      if (Decimal.max(next, prev).div(Decimal.min(next, prev)).gt(limit)) {
        this.logger.error({
          message: 'implausible_rate_move',
          job: JOB,
          correlationId: getCorrelationId(),
          context: { reason: 'implausible_move', currency: code, stored: old, provider: raw, maxMoveFactor: this.options.fxMaxMoveFactor },
        });
        return true;
      }
    }
    return false;
  }

  private async write(quote: UsdQuote): Promise<number> {
    const derived = deriveFxPairs(quote);
    const { pairs } = derived;
    const skipped = [...new Set([...derived.skipped, ...(quote.skippedCodes ?? [])])];
    if (skipped.length > 0) {
      this.logger.warn({ message: 'FX currencies skipped', job: JOB, correlationId: getCorrelationId(), context: { skipped } });
    }
    const events = FX_CURRENCIES.flatMap((base) => buildEvent(base, pairs, quote.asOf));
    // False: another writer committed this asOf (or a newer one) between our read and the lock.
    const written = await this.repository.replaceFxRates(pairs, quote.asOf, quote.provider, events);
    return written ? pairs.length : 0;
  }

  /** Reads the oldest stored `as_of` and publishes it to the gauges; also used once at boot. */
  async oldestAsOf(): Promise<Date | null> {
    const oldest = await this.repository.findOldestFxAsOf();
    this.metrics.setOldestAsOf(oldest);
    return oldest;
  }

  private async checkStaleness(): Promise<number | null> {
    const oldest = await this.oldestAsOf();
    if (oldest === null) return null;
    const ageMs = this.clock().getTime() - oldest.getTime();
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
