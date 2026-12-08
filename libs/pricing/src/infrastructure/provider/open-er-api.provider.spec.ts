import type { HttpService } from '@nestjs/axios';
import { AxiosError, type AxiosRequestConfig, type AxiosResponse } from 'axios';
import { of, throwError, type Observable } from 'rxjs';

import { OpenErApiProvider } from './open-er-api.provider';
import { FxProviderError } from '../../domain/errors/pricing-errors';


const URL = 'https://open.er-api.com/v6/latest/USD';
const UNIX = 1796601601;
const NOW = new Date((UNIX + 3600) * 1000); // one hour after the quote

const body = (rates: string, extra: Record<string, string> = {}): string => {
  const f = { result: '"success"', time_last_update_unix: String(UNIX), base_code: '"USD"', ...extra };
  return `{"result":${f.result},"provider":"https://www.exchangerate-api.com","time_last_update_unix":${f.time_last_update_unix},"base_code":${f.base_code},"rates":${rates}}`;
};
const REAL_RATES = '{"USD":1,"EUR":0.86,"THB":33.994279,"JPY":160.72343,"SGD":1.295633}';

type Get = (url: string, config?: AxiosRequestConfig) => Observable<AxiosResponse<string>>;

function build(get: Get): { provider: OpenErApiProvider; get: jest.Mock<Observable<AxiosResponse<string>>, [string, AxiosRequestConfig?]> } {
  const fn = jest.fn<Observable<AxiosResponse<string>>, [string, AxiosRequestConfig?]>(get);
  const http = { get: fn } as unknown as HttpService;
  return { provider: new OpenErApiProvider(http, { fxStaleAfterHours: 24, fxProviderUrl: URL, fxProviderTimeoutMs: 5000, fxMaxMoveFactor: 1.5 }, () => NOW), get: fn };
}

const ok = (data: string, status = 200): Observable<AxiosResponse<string>> =>
  of({ data, status, statusText: '', headers: {}, config: {} } as AxiosResponse<string>);

async function failure(provider: OpenErApiProvider): Promise<FxProviderError> {
  try {
    await provider.fetchUsdQuote();
  } catch (e) {
    expect(e).toBeInstanceOf(FxProviderError);
    return e as FxProviderError;
  }
  throw new Error('expected FxProviderError');
}

describe('OpenErApiProvider', () => {
  it('should read the real response shape into exact decimal strings', async () => {
    const { provider, get } = build(() => ok(body(REAL_RATES)));
    const quote = await provider.fetchUsdQuote();
    expect(quote.rates).toEqual({ THB: '33.994279', JPY: '160.72343', SGD: '1.295633' });
    expect(quote.asOf).toEqual(new Date(1796601601 * 1000));
    expect(quote.provider).toBe('exchangerate-api');
    expect(get).toHaveBeenCalledWith(URL, {
      timeout: 5000,
      responseType: 'text',
      transformResponse: expect.any(Function) as unknown,
      maxContentLength: 65_536,
      maxBodyLength: 0,
      maxRedirects: 0,
      signal: expect.any(AbortSignal) as unknown,
    });
  });

  it('should keep a rate with more than 15 significant digits as the exact string', async () => {
    const { provider } = build(() => ok(body('{"THB":0.1234567891234567,"JPY":160.72343,"SGD":1.295633}')));
    expect((await provider.fetchUsdQuote()).rates['THB']).toBe('0.1234567891234567');
  });

  it('should ignore a rate named like a wanted code outside the rates object', async () => {
    const { provider } = build(() => ok(`{"THB":1,"time_last_update_unix":1796601601,"result":"success","base_code":"USD","rates":{"THB":33.9}}`));
    expect((await provider.fetchUsdQuote()).rates['THB']).toBe('33.9');
  });

  it('should read rates written with whitespace and line breaks', async () => {
    const { provider } = build(() => ok(body('{\n  "THB" : 33.994279,\n  "JPY":\t160.72343 ,\n  "SGD": 1.295633\n}')));
    expect((await provider.fetchUsdQuote()).rates).toEqual({ THB: '33.994279', JPY: '160.72343', SGD: '1.295633' });
  });

  it('should reject result error as provider_error', async () => {
    const { provider } = build(() => ok(body(REAL_RATES, { result: '"error"' })));
    expect((await failure(provider)).reason).toBe('provider_error');
  });

  it('should map HTTP 429 to rate_limited', async () => {
    const err = new AxiosError('Too many', 'ERR_BAD_REQUEST', undefined, undefined, { status: 429, data: '', statusText: '', headers: {}, config: {} } as AxiosResponse);
    const { provider } = build(() => throwError(() => err));
    const e = await failure(provider);
    expect([e.reason, e.status]).toEqual(['rate_limited', 429]);
  });

  it('should map another non-2xx to http_<status>', async () => {
    const err = new AxiosError('x', 'ERR_BAD_RESPONSE', undefined, undefined, { status: 503, data: '', statusText: '', headers: {}, config: {} } as AxiosResponse);
    const { provider } = build(() => throwError(() => err));
    expect((await failure(provider)).reason).toBe('http_503');
  });

  it('should treat a 2xx-looking non-2xx status passed through as http_<status>', async () => {
    const { provider } = build(() => ok('x', 302));
    expect((await failure(provider)).reason).toBe('http_302');
  });

  it('should map a timeout to timeout', async () => {
    const err = new AxiosError('timeout of 5000ms exceeded', 'ECONNABORTED');
    const { provider } = build(() => throwError(() => err));
    expect((await failure(provider)).reason).toBe('timeout');
  });

  it('should map any other transport error to network_error without the URL in the message', async () => {
    const err = new AxiosError(`connect ECONNREFUSED ${URL}?key=secret`, 'ECONNREFUSED');
    const { provider } = build(() => throwError(() => err));
    const e = await failure(provider);
    expect(e.reason).toBe('network_error');
    expect(e.message).not.toContain('secret');
  });

  it('should reject a non-JSON body as malformed_response', async () => {
    const { provider } = build(() => ok('<html>blocked</html>'));
    expect((await failure(provider)).reason).toBe('malformed_response');
  });

  it('should reject a body with no rates object as malformed_response', async () => {
    const { provider } = build(() => ok('{"result":"success","time_last_update_unix":1796601601,"base_code":"USD"}'));
    expect((await failure(provider)).reason).toBe('malformed_response');
  });

  it.each([['0'], ['-1'], ['"0"'], ['0.0'], ['1e-7'], ['1E5'], ['null']])('should skip a malformed rate %s and keep the other currencies', async (token) => {
    const { provider } = build(() => ok(body(`{"THB":${token},"JPY":160.7,"SGD":1.29}`)));
    const quote = await provider.fetchUsdQuote();
    expect(quote.rates).toEqual({ JPY: '160.7', SGD: '1.29' });
    expect(quote.skippedCodes).toEqual(['THB']);
  });

  it.each([['0'], ['2'], ['1e0'], ['"1"']])('should reject the whole body when USD is present and is %s, not 1', async (usd) => {
    const { provider } = build(() => ok(body(`{"USD":${usd},"THB":33.9,"JPY":160.7,"SGD":1.29}`)));
    expect((await failure(provider)).reason).toBe('malformed_response');
  });

  it('should accept USD written as 1.0', async () => {
    const { provider } = build(() => ok(body('{"USD":1.0,"THB":33.9}')));
    expect((await provider.fetchUsdQuote()).rates).toEqual({ THB: '33.9' });
  });

  describe('one parse, one answer', () => {
    it('should use the last of two top-level rates keys, as JSON.parse does', async () => {
      const text = `{"rates":{"THB":1},"result":"success","time_last_update_unix":${UNIX},"base_code":"USD","rates":{"THB":33.9,"JPY":160.7}}`;
      const { provider } = build(() => ok(text));
      expect((await provider.fetchUsdQuote()).rates).toEqual({ THB: '33.9', JPY: '160.7' });
    });

    it('should ignore a nested object holding a rates key that comes before the real one', async () => {
      const text = `{"meta":{"rates":{"THB":1,"JPY":2}},"result":"success","time_last_update_unix":${UNIX},"base_code":"USD","rates":{"THB":33.9}}`;
      const { provider } = build(() => ok(text));
      expect((await provider.fetchUsdQuote()).rates).toEqual({ THB: '33.9' });
    });

    it('should ignore rates-looking text inside a string value, including a closing brace', async () => {
      const note = JSON.stringify('x "rates":{"THB":1} }');
      const text = `{"provider":${note},"result":"success","time_last_update_unix":${UNIX},"base_code":"USD","rates":{"THB":33.9}}`;
      const { provider } = build(() => ok(text));
      expect((await provider.fetchUsdQuote()).rates).toEqual({ THB: '33.9' });
    });

    it('should not read a rate nested deeper inside rates', async () => {
      const { provider } = build(() => ok(body('{"THB":{"THB":5},"JPY":160.7}')));
      const quote = await provider.fetchUsdQuote();
      expect(quote.rates).toEqual({ JPY: '160.7' });
      expect(quote.skippedCodes).toEqual(['THB']);
    });

    it('should keep every digit of a very long rate token', async () => {
      const { provider } = build(() => ok(body('{"THB":33.99427912345678901234567890}')));
      expect((await provider.fetchUsdQuote()).rates['THB']).toBe('33.99427912345678901234567890');
    });
  });

  describe('time_last_update_unix plausibility', () => {
    const withUnix = (unix: number) => build(() => ok(body(REAL_RATES, { time_last_update_unix: String(unix) })));

    it('should reject a value too large to be a Date as malformed_response', async () => {
      expect((await failure(withUnix(8.64e12 + 1).provider)).reason).toBe('malformed_response');
    });

    it('should reject a quote more than five minutes in the future', async () => {
      expect((await failure(withUnix(UNIX + 3600 + 301).provider)).reason).toBe('malformed_response');
    });

    it('should accept a quote up to five minutes ahead of the clock', async () => {
      await expect(withUnix(UNIX + 3600 + 299).provider.fetchUsdQuote()).resolves.toBeDefined();
    });

    it('should reject a body older than the stale window as stale_quote', async () => {
      expect((await failure(withUnix(UNIX - 24 * 3600).provider)).reason).toBe('stale_quote');
    });

    it('should reject an ancient value as stale_quote', async () => {
      expect((await failure(withUnix(1).provider)).reason).toBe('stale_quote');
    });
  });

  describe('transport hardening', () => {
    it('should map a redirect response to http_<status>', async () => {
      const err = new AxiosError('x', 'ERR_BAD_RESPONSE', undefined, undefined, { status: 302, data: '', statusText: '', headers: {}, config: {} } as AxiosResponse);
      expect((await failure(build(() => throwError(() => err)).provider)).reason).toBe('http_302');
    });

    it('should map a body over the cap to response_too_large', async () => {
      const err = new AxiosError('maxContentLength size of 65536 exceeded', 'ERR_BAD_RESPONSE');
      expect((await failure(build(() => throwError(() => err)).provider)).reason).toBe('response_too_large');
    });

    it('should map an abort of the wall-clock signal to timeout', async () => {
      const err = new AxiosError('canceled', 'ERR_CANCELED');
      expect((await failure(build(() => throwError(() => err)).provider)).reason).toBe('timeout');
    });
  });

  it('should reject a base_code other than USD', async () => {
    const { provider } = build(() => ok(body(REAL_RATES, { base_code: '"EUR"' })));
    expect((await failure(provider)).reason).toBe('malformed_response');
  });

  it.each([['0'], ['-5'], ['1.5'], ['"x"']])('should reject time_last_update_unix %s', async (unix) => {
    const { provider } = build(() => ok(body(REAL_RATES, { time_last_update_unix: unix })));
    expect((await failure(provider)).reason).toBe('malformed_response');
  });

  it('should leave out a wanted currency the provider omits', async () => {
    const { provider } = build(() => ok(body('{"THB":33.9,"SGD":1.29}')));
    expect((await provider.fetchUsdQuote()).rates).toEqual({ THB: '33.9', SGD: '1.29' });
  });
});
