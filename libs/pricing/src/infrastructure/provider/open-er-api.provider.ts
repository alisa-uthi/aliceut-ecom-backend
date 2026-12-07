import { HttpService } from '@nestjs/axios';
import { Inject, Injectable } from '@nestjs/common';
import { isAxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';

import { PRICING_OPTIONS, type PricingJobsOptions } from '../../application/pricing.options';
import { FxProviderError } from '../../domain/errors/pricing-errors';
import type { FxRateProvider, UsdQuote } from '../../domain/ports/fx-rate-provider.port';
import { FX_CURRENCIES } from '../../domain/services/fx-pair-deriver';

/** The host family of open.er-api.com, recorded on every stored row. */
export const OPEN_ER_API_PROVIDER = 'exchangerate-api';

const PLAIN_POSITIVE_DECIMAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

interface Envelope {
  result?: unknown;
  time_last_update_unix?: unknown;
  base_code?: unknown;
  rates?: unknown;
}

/**
 * Adapter for open.er-api.com (keyless). The body is read as TEXT and the envelope fields come from a
 * JSON parse, but the rates never do: each wanted `"<CODE>":<token>` is cut out of the raw `rates`
 * object with a strict regex and kept as the token string, so a rate never passes through a JS float.
 * A currency the provider omits is left out of `rates` (the deriver skips it); a present but malformed,
 * zero, negative or exponent-notation rate fails the whole quote.
 */
@Injectable()
export class OpenErApiProvider implements FxRateProvider {
  constructor(
    private readonly http: HttpService,
    @Inject(PRICING_OPTIONS) private readonly options: PricingJobsOptions,
  ) {}

  async fetchUsdQuote(): Promise<UsdQuote> {
    const text = await this.download();
    return OpenErApiProvider.parse(text);
  }

  private async download(): Promise<string> {
    try {
      const response = await firstValueFrom(
        this.http.get<string>(this.options.fxProviderUrl, {
          timeout: this.options.fxProviderTimeoutMs,
          responseType: 'text',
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
      if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') return new FxProviderError('timeout');
    }
    return new FxProviderError('network_error');
  }

  private static parse(text: string): UsdQuote {
    let envelope: Envelope;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
      envelope = parsed;
    } catch {
      throw new FxProviderError('malformed_response');
    }
    if (envelope.result !== 'success') {
      throw new FxProviderError(envelope.result === undefined ? 'malformed_response' : 'provider_error');
    }
    const unix = envelope.time_last_update_unix;
    if (typeof unix !== 'number' || !Number.isSafeInteger(unix) || unix <= 0) throw new FxProviderError('malformed_response');
    if (envelope.base_code !== 'USD') throw new FxProviderError('malformed_response');
    if (typeof envelope.rates !== 'object' || envelope.rates === null) throw new FxProviderError('malformed_response');
    return { asOf: new Date(unix * 1000), rates: OpenErApiProvider.extractRates(text), provider: OPEN_ER_API_PROVIDER };
  }

  /** The `rates` object is flat, so its raw text runs from `{` to the first `}`. */
  private static extractRates(text: string): Record<string, string> {
    const open = /"rates"\s*:\s*\{([^{}]*)\}/.exec(text);
    if (open === null) throw new FxProviderError('malformed_response');
    const rawRates = open[1] ?? '';
    const rates: Record<string, string> = {};
    for (const code of FX_CURRENCIES) {
      if (code === 'USD') continue;
      const token = new RegExp(String.raw`"${code}"\s*:\s*([^,}\s]+)`).exec(rawRates)?.[1];
      if (token === undefined) continue;
      if (!PLAIN_POSITIVE_DECIMAL.test(token) || /^0(?:\.0*)?$/.test(token)) throw new FxProviderError('malformed_rate');
      rates[code] = token;
    }
    return rates;
  }
}
