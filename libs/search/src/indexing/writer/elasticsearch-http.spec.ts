import { ElasticsearchHttp, esErrorType, indexingErrorFor, isSuccess } from './elasticsearch-http';
import type { FetchLike } from '../../products-index/elasticsearch-index-admin';

function fetchReturning(status: number, body?: unknown): { fetchFn: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetchFn: FetchLike = (url) => {
    urls.push(url);
    const text = body === undefined ? '' : JSON.stringify(body);
    return Promise.resolve({ status, ok: status >= 200 && status < 300, text: () => Promise.resolve(text) });
  };
  return { fetchFn, urls };
}

describe('ElasticsearchHttp', () => {
  it('should join node and path without a double slash and parse a JSON body', async () => {
    const { fetchFn, urls } = fetchReturning(200, { result: 'updated' });
    const http = new ElasticsearchHttp('http://es:9200/', 1000, fetchFn);

    const response = await http.request('POST', '/products/_update/p1', { doc: {} });

    expect(urls).toEqual(['http://es:9200/products/_update/p1']);
    expect(response).toEqual({ status: 200, body: { result: 'updated' } });
  });

  it('should reject with a retryable error when the node does not answer', async () => {
    const fetchFn: FetchLike = () => Promise.reject(new TypeError('fetch failed'));
    const http = new ElasticsearchHttp('http://es:9200', 1000, fetchFn);

    await expect(http.request('GET', '/x')).rejects.toMatchObject({ name: 'SearchIndexingError', retryable: true });
  });
});

describe('indexingErrorFor', () => {
  it.each([
    [429, true],
    [409, true],
    [500, true],
    [503, true],
    [400, false],
    [404, false],
  ])('should classify HTTP %i as retryable=%s', (status, retryable) => {
    expect(indexingErrorFor('POST update', { status, body: { error: { type: 'x' } } }).retryable).toBe(retryable);
  });

  it('should keep the Elasticsearch error type readable in the message', () => {
    const error = indexingErrorFor('POST update', { status: 400, body: { error: { type: 'strict_dynamic_mapping_exception' } } });
    expect(error.message).toContain('strict_dynamic_mapping_exception');
  });
});

describe('helpers', () => {
  it('should read the error type from a body and tolerate any other shape', () => {
    expect(esErrorType({ error: { type: 'document_missing_exception' } })).toBe('document_missing_exception');
    expect(esErrorType(undefined)).toBeUndefined();
    expect(esErrorType('text')).toBeUndefined();
  });

  it('should treat only 2xx as success', () => {
    expect(isSuccess({ status: 200, body: undefined })).toBe(true);
    expect(isSuccess({ status: 404, body: undefined })).toBe(false);
  });
});
