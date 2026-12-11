import { firstValueFrom, type Observable } from 'rxjs';

import { OutboundHttpError } from './outbound-http-error';

export interface OutboundFetchInit {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

/** The slice of `fetch` the helper needs; tests pass a fake. */
export type OutboundFetch = (url: string, init: OutboundFetchInit) => Promise<{ status: number; text(): Promise<string> }>;

export interface OutboundRequest {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  /** Hard wall-clock deadline for the call, body read included. */
  timeoutMs: number;
}

export interface OutboundResponse {
  status: number;
  bodyText: string;
}

/**
 * One fetch-style request. Any HTTP status is returned as is (the caller decides what a 404 or 500 means);
 * only a call that never produced a complete response throws: `timeout` or `network_error`. The deadline is an
 * AbortController plus a timer that covers the body read and is always cleared.
 */
export async function fetchText(fetchFn: OutboundFetch, url: string, request: OutboundRequest): Promise<OutboundResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs);
  try {
    const response = await fetchFn(url, {
      method: request.method,
      ...(request.headers ? { headers: request.headers } : {}),
      ...(request.body === undefined ? {} : { body: request.body }),
      signal: controller.signal,
    });
    return { status: response.status, bodyText: await response.text() };
  } catch (error) {
    throw new OutboundHttpError(controller.signal.aborted ? 'timeout' : 'network_error', undefined, error);
  } finally {
    clearTimeout(timer);
  }
}

/** The slice of Nest's `HttpService` the axios helper needs. Structural, so this lib never imports axios. */
export interface AxiosTextClient {
  get(
    url: string,
    config: {
      timeout: number;
      signal: AbortSignal;
      responseType: 'text';
      maxContentLength: number;
      maxBodyLength: number;
      maxRedirects: number;
      transformResponse: (data: unknown) => unknown;
    },
  ): Observable<{ status: number; data: unknown }>;
}

export interface AxiosGetOptions {
  timeoutMs: number;
  maxBodyBytes: number;
}

function axiosFailure(error: unknown): { code?: string; message: string; status?: number } | undefined {
  if (typeof error !== 'object' || error === null || (error as { isAxiosError?: unknown }).isAxiosError !== true) return undefined;
  const e = error as { code?: string; message?: string; response?: { status?: number } };
  return { ...(e.code === undefined ? {} : { code: e.code }), message: e.message ?? '', ...(e.response?.status === undefined ? {} : { status: e.response.status }) };
}

/**
 * GET with a hard deadline, a body-size cap and no redirects; the body comes back as raw text. A non-2xx answer
 * throws `rate_limited` (429) or `http_<status>`. The reason is always a fixed tag: the axios message can carry
 * the URL, so it is never copied (it stays on `cause`).
 */
export async function axiosGetText(http: AxiosTextClient, url: string, options: AxiosGetOptions): Promise<OutboundResponse> {
  try {
    const response = await firstValueFrom(
      http.get(url, {
        timeout: options.timeoutMs,
        // A hard wall-clock deadline: axios's own timeout is not guaranteed to bound a slow-trickle body.
        signal: AbortSignal.timeout(options.timeoutMs),
        responseType: 'text',
        maxContentLength: options.maxBodyBytes,
        maxBodyLength: 0,
        maxRedirects: 0,
        transformResponse: (data: unknown) => data,
      }),
    );
    if (response.status < 200 || response.status >= 300) {
      throw statusError(response.status);
    }
    return { status: response.status, bodyText: typeof response.data === 'string' ? response.data : '' };
  } catch (error) {
    throw toOutboundError(error);
  }
}

function statusError(status: number): OutboundHttpError {
  return new OutboundHttpError(status === 429 ? 'rate_limited' : `http_${status}`, status);
}

function toOutboundError(error: unknown): OutboundHttpError {
  if (error instanceof OutboundHttpError) return error;
  const failure = axiosFailure(error);
  if (failure) {
    if (failure.status !== undefined) return statusError(failure.status);
    if (failure.message.includes('maxContentLength')) return new OutboundHttpError('response_too_large', undefined, error);
    if (failure.code === 'ECONNABORTED' || failure.code === 'ETIMEDOUT' || failure.code === 'ERR_CANCELED') return new OutboundHttpError('timeout', undefined, error);
  }
  return new OutboundHttpError('network_error', undefined, error);
}

/** Joins a base URL and an absolute path without doubling or dropping the slash. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`;
}
