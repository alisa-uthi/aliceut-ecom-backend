import { HttpService } from '@nestjs/axios';
import { Inject, Injectable } from '@nestjs/common';

import { FxProviderError, type FxRateProvider, type UsdQuote } from '@lib/contracts';

import { axiosGetText } from '../_http/outbound-http';
import { OutboundHttpError } from '../_http/outbound-http-error';

/** The host family of open.er-api.com, recorded on every stored row. */
export const OPEN_ER_API_PROVIDER = 'exchangerate-api';

/** What the adapter needs, bound by the host app so this lib knows nothing of its config. */
export interface OpenErApiOptions {
  /** A keyless endpoint answering the open.er-api.com shape. */
  url: string;
  timeoutMs: number;
  /** A quote older than this is rejected as `stale_quote`. */
  staleAfterHours: number;
  /** The currency codes to read; others in the answer are ignored. */
  currencies: readonly string[];
  clock: () => Date;
}

export const OPEN_ER_API_OPTIONS = Symbol('OpenErApiOptions');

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
    @Inject(OPEN_ER_API_OPTIONS) private readonly options: OpenErApiOptions,
  ) {}

  async fetchUsdQuote(): Promise<UsdQuote> {
    const text = await this.download();
    return this.parse(text);
  }

  private async download(): Promise<string> {
    try {
      const response = await axiosGetText(this.http, this.options.url, {
        timeoutMs: this.options.timeoutMs,
        maxBodyBytes: MAX_BODY_BYTES,
      });
      return response.bodyText;
    } catch (error) {
      // The reason is a fixed tag, so the provider URL never reaches the error.
      if (error instanceof OutboundHttpError) throw new FxProviderError(error.reason, error.status);
      throw new FxProviderError('network_error');
    }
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
    for (const code of this.options.currencies) {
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
    const now = this.options.clock().getTime();
    if (asOf.getTime() > now + MAX_FUTURE_SKEW_MS) throw new FxProviderError('malformed_response');
    if (now - asOf.getTime() > this.options.staleAfterHours * MS_PER_HOUR) throw new FxProviderError('stale_quote');
    return asOf;
  }
}
