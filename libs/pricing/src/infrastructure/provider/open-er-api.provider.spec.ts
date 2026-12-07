import type { HttpService } from '@nestjs/axios';
import { AxiosError, type AxiosRequestConfig, type AxiosResponse } from 'axios';
import { of, throwError, type Observable } from 'rxjs';

import { OpenErApiProvider } from './open-er-api.provider';
import { FxProviderError } from '../../domain/errors/pricing-errors';


const URL = 'https://open.er-api.com/v6/latest/USD';

const body = (rates: string, extra: Record<string, string> = {}): string => {
  const f = { result: '"success"', time_last_update_unix: '1796601601', base_code: '"USD"', ...extra };
  return `{"result":${f.result},"provider":"https://www.exchangerate-api.com","time_last_update_unix":${f.time_last_update_unix},"base_code":${f.base_code},"rates":${rates}}`;
};
const REAL_RATES = '{"USD":1,"EUR":0.86,"THB":33.994279,"JPY":160.72343,"SGD":1.295633}';

type Get = (url: string, config?: AxiosRequestConfig) => Observable<AxiosResponse<string>>;

function build(get: Get): { provider: OpenErApiProvider; get: jest.Mock<Observable<AxiosResponse<string>>, [string, AxiosRequestConfig?]> } {
  const fn = jest.fn<Observable<AxiosResponse<string>>, [string, AxiosRequestConfig?]>(get);
  const http = { get: fn } as unknown as HttpService;
  return { provider: new OpenErApiProvider(http, { fxStaleAfterHours: 24, fxProviderUrl: URL, fxProviderTimeoutMs: 5000 }), get: fn };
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
    expect(get).toHaveBeenCalledWith(URL, { timeout: 5000, responseType: 'text', transformResponse: expect.any(Function) as unknown });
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

  it.each([['0'], ['-1'], ['"0"'], ['0.0']])('should reject a non-positive rate %s as malformed_rate', async (token) => {
    const { provider } = build(() => ok(body(`{"THB":${token},"JPY":160.7,"SGD":1.29}`)));
    expect((await failure(provider)).reason).toBe('malformed_rate');
  });

  it('should reject an exponent rate as malformed_rate', async () => {
    const { provider } = build(() => ok(body('{"THB":1e-7,"JPY":160.7,"SGD":1.29}')));
    expect((await failure(provider)).reason).toBe('malformed_rate');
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
