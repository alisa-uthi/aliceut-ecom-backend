import { FxProviderError } from './fx/fx-rate-provider';
import { SearchIndexingError } from './search/search-indexing.error';

describe('FxProviderError', () => {
  it('should carry the reason and status in a fixed-format message', () => {
    const error = new FxProviderError('rate_limited', 429);

    expect({ code: error.code, reason: error.reason, status: error.status, message: error.message, context: error.context }).toEqual({
      code: 'FX_PROVIDER_ERROR',
      reason: 'rate_limited',
      status: 429,
      message: 'FX provider failed: rate_limited',
      context: { reason: 'rate_limited', status: 429 },
    });
  });

  it('should leave status undefined when the failure had no HTTP answer', () => {
    const error = new FxProviderError('timeout');

    expect(error.status).toBeUndefined();
    expect(error.name).toBe('FxProviderError');
  });
});

describe('SearchIndexingError', () => {
  it('should carry retryable, status and cause', () => {
    const cause = new Error('boom');
    const error = new SearchIndexingError('Elasticsearch index failed with HTTP 503', true, { cause, status: 503 });

    expect({ name: error.name, retryable: error.retryable, status: error.status, cause: error.cause }).toEqual({
      name: 'SearchIndexingError',
      retryable: true,
      status: 503,
      cause,
    });
  });

  it('should have no cause and no status when none is given', () => {
    const error = new SearchIndexingError('bad payload', false);

    expect({ retryable: error.retryable, status: error.status, cause: error.cause }).toEqual({ retryable: false, status: undefined, cause: undefined });
  });
});
