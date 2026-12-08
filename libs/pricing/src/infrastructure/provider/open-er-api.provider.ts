import { HttpService } from '@nestjs/axios';
import { Inject, Injectable } from '@nestjs/common';
import { isAxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';

import { PRICING_CLOCK, PRICING_OPTIONS, type PricingClock, type PricingJobsOptions } from '../../application/pricing.options';
import { FxProviderError } from '../../domain/errors/pricing-errors';
import type { FxRateProvider, UsdQuote } from '../../domain/ports/fx-rate-provider.port';
import { FX_CURRENCIES } from '../../domain/services/fx-pair-deriver';

/** The host family of open.er-api.com, recorded on every stored row. */
export const OPEN_ER_API_PROVIDER = 'exchangerate-api';

const PLAIN_POSITIVE_DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const USD_ONE = /^1(?:\.0+)?$/;
const MAX_BODY_BYTES = 65_536;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;
const MS_PER_HOUR = 3_600_000;

interface Envelope {
  result?: unknown;
  time_last_update_unix?: unknown;
  base_code?: unknown;
  rates?: unknown;
}

/** One numeric (or other primitive) token the reviver saw: who held it, under which key, exactly as written. */
interface Seen {
  holder: unknown;
  key: string;
  source: string;
}

/**
 * Adapter for open.er-api.com (keyless). The body is parsed ONCE with `JSON.parse` and a reviver that reads
 * `context.source` (the exact token text, Node 21+; the repo needs 22.12 anyway), so the envelope, the key
 * set and the rate strings all come from the same parse and cannot disagree: a duplicate `rates` key, a
 * nested `rates`, or `"rates"` text inside a string behave exactly as `JSON.parse` says. A rate never passes
 * through a JS float. A currency the provider omits is left out; one whose token is malformed, zero, negative
 * or in exponent notation is skipped and reported in `skippedCodes`, the others are kept.
 */
@Injectable()
export class OpenErApiProvider implements FxRateProvider {
  constructor(
    private readonly http: HttpService,
    @Inject(PRICING_OPTIONS) private readonly options: PricingJobsOptions,
    @Inject(PRICING_CLOCK) private readonly clock: PricingClock,
  ) {}

  async fetchUsdQuote(): Promise<UsdQuote> {
    const text = await this.download();
    return this.parse(text);
  }

  private async download(): Promise<string> {
    try {
      const response = await firstValueFrom(
        this.http.get<string>(this.options.fxProviderUrl, {
          timeout: this.options.fxProviderTimeoutMs,
          // A hard wall-clock deadline: axios's own timeout is not guaranteed to bound a slow-trickle body.
          signal: AbortSignal.timeout(this.options.fxProviderTimeoutMs),
          responseType: 'text',
          maxContentLength: MAX_BODY_BYTES,
          maxBodyLength: 0,
          maxRedirects: 0,
          transformResponse: (data: unknown) => data,
        }),
      );
      if (response.status < 200 || response.status >= 300) {
        throw new FxProviderError(`http_${response.status}`, response.status);
      }
      return typeof response.data === 'string' ? response.data : '';
    } catch (error) {
      throw OpenErApiProvider.toProviderError(error);
    }
  }

  // The reason is a fixed tag: the axios message can carry the URL, so it is never copied.
  private static toProviderError(error: unknown): FxProviderError {
    if (error instanceof FxProviderError) return error;
    if (isAxiosError(error)) {
      const status = error.response?.status;
      if (status === 429) return new FxProviderError('rate_limited', 429);
      if (status !== undefined) return new FxProviderError(`http_${status}`, status);
      if (error.message.includes('maxContentLength')) return new FxProviderError('response_too_large');
      if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' || error.code === 'ERR_CANCELED') return new FxProviderError('timeout');
    }
    return new FxProviderError('network_error');
  }

  private parse(text: string): UsdQuote {
    const seen: Seen[] = [];
    let envelope: Envelope;
    try {
      const parsed: unknown = JSON.parse(text, function (this: unknown, key: string, value: unknown, context?: { source?: string }) {
        if (context?.source !== undefined) seen.push({ holder: this, key, source: context.source });
        return value;
      });
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
      envelope = parsed;
    } catch {
      throw new FxProviderError('malformed_response');
    }
    if (envelope.result !== 'success') {
      throw new FxProviderError(envelope.result === undefined ? 'malformed_response' : 'provider_error');
    }
    const asOf = this.checkedAsOf(envelope.time_last_update_unix);
    if (envelope.base_code !== 'USD') throw new FxProviderError('malformed_response');
    const rates = envelope.rates;
    if (typeof rates !== 'object' || rates === null || Array.isArray(rates)) throw new FxProviderError('malformed_response');

    // Only tokens whose holder IS the final top-level rates object count.
    const tokens = new Map<string, string>();
    for (const entry of seen) if (entry.holder === rates) tokens.set(entry.key, entry.source);
    const usd = tokens.get('USD');
    if (Object.prototype.hasOwnProperty.call(rates, 'USD') && (usd === undefined || !USD_ONE.test(usd))) {
      throw new FxProviderError('malformed_response');
    }
    const out: Record<string, string> = {};
    const skippedCodes: string[] = [];
    for (const code of FX_CURRENCIES) {
      if (code === 'USD' || !Object.prototype.hasOwnProperty.call(rates, code)) continue;
      const token = tokens.get(code);
      if (token === undefined || !PLAIN_POSITIVE_DECIMAL.test(token) || /^0(?:\.0*)?$/.test(token)) skippedCodes.push(code);
      else out[code] = token;
    }
    return { asOf, rates: out, provider: OPEN_ER_API_PROVIDER, skippedCodes };
  }

  private checkedAsOf(unix: unknown): Date {
    if (typeof unix !== 'number' || !Number.isSafeInteger(unix) || unix <= 0) throw new FxProviderError('malformed_response');
    const asOf = new Date(unix * 1000);
    if (Number.isNaN(asOf.getTime())) throw new FxProviderError('malformed_response');
    const now = this.clock().getTime();
    if (asOf.getTime() > now + MAX_FUTURE_SKEW_MS) throw new FxProviderError('malformed_response');
    if (now - asOf.getTime() > this.options.fxStaleAfterHours * MS_PER_HOUR) throw new FxProviderError('stale_quote');
    return asOf;
  }
}
