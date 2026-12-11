import { of, throwError } from 'rxjs';

import { axiosGetText, fetchText, type AxiosTextClient, type OutboundFetch } from './outbound-http';
import { OutboundHttpError } from './outbound-http-error';

const URL = 'https://secret.example/path?token=abc';

async function failure(promise: Promise<unknown>): Promise<OutboundHttpError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(OutboundHttpError);
    return e as OutboundHttpError;
  }
  throw new Error('expected OutboundHttpError');
}

describe('fetchText', () => {
  it('should return any status with its body text and pass method, headers, body and a signal', async () => {
    const fetchFn = jest.fn<ReturnType<OutboundFetch>, Parameters<OutboundFetch>>(() => Promise.resolve({ status: 503, text: () => Promise.resolve('down') }));

    const response = await fetchText(fetchFn, URL, { method: 'PUT', headers: { a: 'b' }, body: '{}', timeoutMs: 100 });

    expect(response).toEqual({ status: 503, bodyText: 'down' });
    expect(fetchFn).toHaveBeenCalledWith(URL, { method: 'PUT', headers: { a: 'b' }, body: '{}', signal: expect.any(AbortSignal) as unknown });
  });

  it('should omit headers and body when none are given', async () => {
    const fetchFn = jest.fn<ReturnType<OutboundFetch>, Parameters<OutboundFetch>>(() => Promise.resolve({ status: 200, text: () => Promise.resolve('') }));
    await fetchText(fetchFn, URL, { method: 'GET', timeoutMs: 100 });
    expect(Object.keys(fetchFn.mock.calls[0]?.[1] ?? {}).sort()).toEqual(['method', 'signal']);
  });

  it('should tag a network failure without the URL', async () => {
    const error = await failure(fetchText(() => Promise.reject(new TypeError(`fetch failed ${URL}`)), URL, { method: 'GET', timeoutMs: 100 }));
    expect([error.reason, error.message]).toEqual(['network_error', 'network_error']);
  });

  it('should tag a missed deadline as timeout', async () => {
    const hang: OutboundFetch = (_url, init) =>
      new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    expect((await failure(fetchText(hang, URL, { method: 'GET', timeoutMs: 10 }))).reason).toBe('timeout');
  });
});

describe('axiosGetText', () => {
  const options = { timeoutMs: 5000, maxBodyBytes: 65_536 };
  const client = (result: ReturnType<AxiosTextClient['get']>): { http: AxiosTextClient; get: jest.Mock } => {
    const get = jest.fn(() => result);
    return { http: { get }, get };
  };
  const axiosError = (fields: { code?: string; message?: string; status?: number }): unknown => ({
    isAxiosError: true,
    code: fields.code,
    message: fields.message ?? 'boom',
    response: fields.status === undefined ? undefined : { status: fields.status },
  });

  it('should send the hardened request config and return the raw text', async () => {
    const { http, get } = client(of({ status: 200, data: 'raw' }));
    await expect(axiosGetText(http, URL, options)).resolves.toEqual({ status: 200, bodyText: 'raw' });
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

  it('should return an empty text for a non-string body', async () => {
    const { http } = client(of({ status: 200, data: { a: 1 } }));
    await expect(axiosGetText(http, URL, options)).resolves.toEqual({ status: 200, bodyText: '' });
  });

  it.each([
    [{ status: 429 }, 'rate_limited', 429],
    [{ status: 503 }, 'http_503', 503],
    [{ message: 'maxContentLength size of 65536 exceeded' }, 'response_too_large', undefined],
    [{ code: 'ECONNABORTED' }, 'timeout', undefined],
    [{ code: 'ETIMEDOUT' }, 'timeout', undefined],
    [{ code: 'ERR_CANCELED' }, 'timeout', undefined],
    [{ code: 'ECONNRESET' }, 'network_error', undefined],
  ])('should map axios failure %j to %s', async (fields, reason, status) => {
    const { http } = client(throwError(() => axiosError(fields)));
    const error = await failure(axiosGetText(http, URL, options));
    expect([error.reason, error.status]).toEqual([reason, status]);
  });

  it('should map a non-2xx response that axios did not reject', async () => {
    const { http } = client(of({ status: 429, data: '' }));
    expect((await failure(axiosGetText(http, URL, options))).reason).toBe('rate_limited');
  });

  it('should tag a non-axios failure as network_error and keep the URL out of the message', async () => {
    const { http } = client(throwError(() => new Error(URL)));
    const error = await failure(axiosGetText(http, URL, options));
    expect([error.reason, error.message]).toEqual(['network_error', 'network_error']);
  });
});
