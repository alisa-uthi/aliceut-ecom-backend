import { ElasticsearchClient, esErrorType, isSuccess } from './elasticsearch-client';
import type { OutboundFetch } from '../_http/outbound-http';
import { OutboundHttpError } from '../_http/outbound-http-error';

function reply(status: number, text: string): { fetchFn: jest.Mock; client: ElasticsearchClient } {
  const fetchFn = jest.fn(() => Promise.resolve({ status, text: () => Promise.resolve(text) }));
  return { fetchFn, client: new ElasticsearchClient('http://es:9200/', 1000, fetchFn as OutboundFetch) };
}

describe('ElasticsearchClient', () => {
  it('should join node and path without a double slash, send JSON and parse the answer', async () => {
    const { client, fetchFn } = reply(200, '{"result":"updated"}');

    const response = await client.request('POST', '/products/_update/p1', { doc: {} });

    expect(response).toEqual({ status: 200, text: '{"result":"updated"}', body: { result: 'updated' } });
    expect(fetchFn).toHaveBeenCalledWith('http://es:9200/products/_update/p1', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"doc":{}}',
      signal: expect.any(AbortSignal) as unknown,
    });
  });

  it('should send no body or content type for a bodiless call', async () => {
    const { client, fetchFn } = reply(200, '');
    const response = await client.request('GET', '/x');
    expect(response.body).toBeUndefined();
    expect(Object.keys((fetchFn.mock.calls[0] as unknown[])[1] as object).sort()).toEqual(['method', 'signal']);
  });

  it('should keep a non-JSON answer as text', async () => {
    const { client } = reply(502, '<html>');
    await expect(client.request('GET', '/x')).resolves.toMatchObject({ status: 502, body: '<html>' });
  });

  it('should send an already serialized body as is', async () => {
    const { client, fetchFn } = reply(200, '{}');
    await client.requestRaw('PUT', '/i', '{"a":1}');
    expect((fetchFn.mock.calls[0] as unknown[])[1]).toMatchObject({ body: '{"a":1}' });
  });

  it('should throw OutboundHttpError when the node does not answer', async () => {
    const client = new ElasticsearchClient('http://es:9200', 1000, () => Promise.reject(new TypeError('fetch failed')));
    await expect(client.request('GET', '/x')).rejects.toBeInstanceOf(OutboundHttpError);
  });
});

describe('helpers', () => {
  it('should read the error type from a body and tolerate any other shape', () => {
    expect(esErrorType({ error: { type: 'document_missing_exception' } })).toBe('document_missing_exception');
    expect(esErrorType({ error: 'x' })).toBeUndefined();
    expect(esErrorType(undefined)).toBeUndefined();
    expect(esErrorType('text')).toBeUndefined();
  });

  it('should treat only 2xx as success', () => {
    expect(isSuccess({ status: 200 })).toBe(true);
    expect(isSuccess({ status: 404 })).toBe(false);
  });
});
