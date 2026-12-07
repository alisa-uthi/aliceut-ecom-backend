import { HttpProductIndexWriter } from './http-product-index-writer';
import type { OfferEntry, ProductDocument } from './product-index-writer';
import type { FetchLike } from '../../products-index/elasticsearch-index-admin';

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | undefined;
}

function harness(responses: Array<{ status: number; body?: unknown }> = []): { writer: HttpProductIndexWriter; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...responses];
  const fetchFn: FetchLike = (url, init) => {
    calls.push({ method: init.method, url, body: init.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>) });
    const next = queue.shift() ?? { status: 200, body: {} };
    const text = next.body === undefined ? '' : JSON.stringify(next.body);
    return Promise.resolve({ status: next.status, ok: next.status >= 200 && next.status < 300, text: () => Promise.resolve(text) });
  };
  return { writer: new HttpProductIndexWriter('http://es:9200', 1000, fetchFn), calls };
}

const entry: OfferEntry = {
  offer_id: 'o1',
  seller_profile_id: 's1',
  seller_name: 'Seller',
  seller_active: true,
  status: 'ACTIVE',
  native_currency_code: 'USD',
  amount: '10.0000',
  price_type: 'LIST',
  compare_at_amount: null,
  display_prices: { USD: '10.0000' },
};

const doc: ProductDocument = {
  product_id: 'p1',
  title: 'T',
  brand: null,
  description: null,
  category_id: 'c1',
  category_path: ['electronics'],
  status: 'ACTIVE',
  created_at: '2026-12-07T00:00:00.000Z',
  images: [],
  variants: [],
};

describe('HttpProductIndexWriter', () => {
  it('should merge product fields with doc_as_upsert and never send a whole-document PUT', async () => {
    const { writer, calls } = harness();
    await writer.upsertProduct(doc);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', url: 'http://es:9200/products/_update/p1?retry_on_conflict=3' });
    expect(calls[0]?.body).toEqual({ doc, doc_as_upsert: true });
  });

  it('should delete by id and treat a missing document as success', async () => {
    const { writer, calls } = harness([{ status: 404, body: { result: 'not_found' } }]);
    await expect(writer.deleteProduct('p1')).resolves.toBeUndefined();
    expect(calls[0]).toMatchObject({ method: 'DELETE', url: 'http://es:9200/products/_doc/p1' });
  });

  it('should not treat a missing index as a deleted document', async () => {
    const { writer } = harness([{ status: 404, body: { error: { type: 'index_not_found_exception' } } }]);
    await expect(writer.deleteProduct('p1')).rejects.toMatchObject({ retryable: false });
  });

  it('should script the offer merge with scripted_upsert and an empty upsert document', async () => {
    const { writer, calls } = harness();
    await writer.mergeOffer('p1', entry, '2026-12-07T01:00:00.000Z');

    const body = calls[0]?.body as { scripted_upsert: boolean; upsert: unknown; script: { params: Record<string, unknown> } };
    expect(body.scripted_upsert).toBe(true);
    expect(body.upsert).toEqual({});
    expect(body.script.params).toEqual({ product_id: 'p1', entry, occurred_at: '2026-12-07T01:00:00.000Z' });
  });

  it('should script availability with scripted_upsert and the absolute quantity', async () => {
    const { writer, calls } = harness();
    await writer.setAvailability('p1', 'o1', 7, '2026-12-07T01:00:00.000Z');

    const body = calls[0]?.body as { scripted_upsert: boolean; script: { params: Record<string, unknown> } };
    expect(body.scripted_upsert).toBe(true);
    expect(body.script.params).toEqual({ product_id: 'p1', offer_id: 'o1', available_qty: 7, occurred_at: '2026-12-07T01:00:00.000Z' });
  });

  it('should set an offer status without scripted_upsert, carrying the event time, and treat document_missing as a no-op', async () => {
    const { writer, calls } = harness([{ status: 404, body: { error: { type: 'document_missing_exception' } } }]);
    await expect(writer.setOfferStatus('p1', 'o1', 'INACTIVE', '2026-12-07T01:00:00.000Z')).resolves.toBeUndefined();

    const body = calls[0]?.body as { scripted_upsert?: unknown; upsert?: unknown; script: { params: Record<string, unknown> } };
    expect(calls[0]?.url).toBe('http://es:9200/products/_update/p1?retry_on_conflict=3');
    expect(body.scripted_upsert).toBeUndefined();
    expect(body.upsert).toBeUndefined();
    expect(body.script.params).toEqual({ offer_id: 'o1', status: 'INACTIVE', occurred_at: '2026-12-07T01:00:00.000Z' });
  });

  it('should remove an entry without scripted_upsert and treat document_missing as a no-op', async () => {
    const { writer, calls } = harness([{ status: 404, body: { error: { type: 'document_missing_exception' } } }]);
    await expect(writer.removeOffer('p1', 'o1')).resolves.toBeUndefined();

    const body = calls[0]?.body as Record<string, unknown>;
    expect(body['scripted_upsert']).toBeUndefined();
    expect(body['upsert']).toBeUndefined();
  });

  it('should not treat a missing index as a no-op', async () => {
    const { writer } = harness([{ status: 404, body: { error: { type: 'index_not_found_exception' } } }]);
    await expect(writer.removeOffer('p1', 'o1')).rejects.toMatchObject({ retryable: false });
  });

  it('should mark a 5xx answer retryable and a 400 answer not retryable', async () => {
    await expect(harness([{ status: 503 }]).writer.upsertProduct(doc)).rejects.toMatchObject({ retryable: true });
    await expect(harness([{ status: 400, body: { error: { type: 'strict_dynamic_mapping_exception' } } }]).writer.upsertProduct(doc)).rejects.toMatchObject({
      retryable: false,
    });
  });

  it('should send nothing when a seller event names no offers', async () => {
    const { writer, calls } = harness();
    await writer.setSellerActive([], false, '2026-12-07T01:00:00.000Z');
    expect(calls).toHaveLength(0);
  });

  it('should refresh before a by-query update so unrefreshed documents are visible', async () => {
    const { writer, calls } = harness();
    await writer.setSellerActive(['o1', 'o2'], false, '2026-12-07T01:00:00.000Z');

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST http://es:9200/products/_refresh',
      'POST http://es:9200/products/_update_by_query?conflicts=proceed',
    ]);
    const body = calls[1]?.body as { query: unknown; script: { params: Record<string, unknown> } };
    expect(body.query).toEqual({ nested: { path: 'offers', query: { terms: { 'offers.offer_id': ['o1', 'o2'] } } } });
    expect(body.script.params).toEqual({ offer_set: { o1: true, o2: true }, active: false, occurred_at: '2026-12-07T01:00:00.000Z' });
  });

  it('should send a chunk of 3 ids as an offer_set map of exactly those 3 keys and no offer_ids param', async () => {
    const { writer, calls } = harness();
    await writer.setSellerActive(['a', 'b', 'c'], true, '2026-12-07T01:00:00.000Z');

    const params = (calls[1]?.body as { script: { params: Record<string, unknown> } }).script.params;
    expect(Object.keys(params['offer_set'] as object).sort()).toEqual(['a', 'b', 'c']);
    expect(Object.values(params['offer_set'] as object)).toEqual([true, true, true]);
    expect(params).not.toHaveProperty('offer_ids');
  });

  it('should match renames on the seller profile id', async () => {
    const { writer, calls } = harness();
    await writer.renameSeller('s1', 'New Name');
    const body = calls[1]?.body as { query: unknown; script: { params: Record<string, unknown> } };
    expect(body.query).toEqual({ nested: { path: 'offers', query: { term: { 'offers.seller_profile_id': 's1' } } } });
    expect(body.script.params).toEqual({ seller_profile_id: 's1', seller_name: 'New Name' });
  });

  it('should match FX updates on the offer native currency', async () => {
    const { writer, calls } = harness();
    await writer.applyFxRates('THB', [{ currency_code: 'USD', rate: '0.02857143' }]);
    const body = calls[1]?.body as { query: unknown; script: { params: Record<string, unknown> } };
    expect(body.query).toEqual({ nested: { path: 'offers', query: { term: { 'offers.native_currency_code': 'THB' } } } });
    expect(body.script.params).toEqual({ base: 'THB', rates: [{ currency_code: 'USD', rate: '0.02857143' }] });
  });

  it('should fail a by-query update that reports per-document failures, retryably', async () => {
    const { writer } = harness([{ status: 200 }, { status: 200, body: { failures: [{ cause: { type: 'script_exception' } }] } }]);
    await expect(writer.setSellerActive(['o1'], true, '2026-12-07T01:00:00.000Z')).rejects.toMatchObject({ retryable: true });
  });

  it('should treat version conflicts as retryable', async () => {
    const { writer } = harness([{ status: 200 }, { status: 200, body: { version_conflicts: 2, failures: [] } }]);
    await expect(writer.renameSeller('s1', 'N')).rejects.toMatchObject({ retryable: true });
  });

  it('should classify by-query failures by their status', async () => {
    const run = (failures: unknown[]) =>
      harness([{ status: 200 }, { status: 200, body: { failures } }]).writer.renameSeller('s1', 'N');
    await expect(run([{ status: 400 }])).rejects.toMatchObject({ retryable: false });
    await expect(run([{ status: 429 }])).rejects.toMatchObject({ retryable: true });
    await expect(run([{ status: 503 }])).rejects.toMatchObject({ retryable: true });
    await expect(run([{ status: 408 }, { status: 409 }])).rejects.toMatchObject({ retryable: true });
    await expect(run([{ status: 503 }, { status: 400 }])).rejects.toMatchObject({ retryable: false });
  });

  it('should chunk a large seller event into by-query calls of at most 5000 ids with one refresh', async () => {
    const { writer, calls } = harness();
    const ids = Array.from({ length: 12000 }, (_, i) => `o${i}`);
    await writer.setSellerActive(ids, false, '2026-12-07T01:00:00.000Z');

    expect(calls.filter((c) => c.url.endsWith('/_refresh'))).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://es:9200/products/_refresh');
    const byQuery = calls.filter((c) => c.url.includes('_update_by_query'));
    expect(byQuery).toHaveLength(3);
    const sizes = byQuery.map((c) => Object.keys((c.body as { script: { params: { offer_set: Record<string, true> } } }).script.params.offer_set).length);
    expect(sizes).toEqual([5000, 5000, 2000]);
  });

  it.each([
    [5000, [5000]],
    [5001, [5000, 1]],
  ])('should send %i offer ids as by-query calls of sizes %j with one refresh', async (count, expected) => {
    const { writer, calls } = harness();
    const ids = Array.from({ length: count }, (_, i) => `o${i}`);
    await writer.setSellerActive(ids, true, '2026-12-07T01:00:00.000Z');

    expect(calls.filter((c) => c.url.endsWith('/_refresh'))).toHaveLength(1);
    const byQuery = calls.filter((c) => c.url.includes('_update_by_query'));
    const sizes = byQuery.map((c) => Object.keys((c.body as { script: { params: { offer_set: Record<string, true> } } }).script.params.offer_set).length);
    expect(sizes).toEqual(expected);
  });

  describe('timeouts', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    function hanging(): { writer: HttpProductIndexWriter; signals: Map<string, AbortSignal> } {
      const signals = new Map<string, AbortSignal>();
      const fetchFn: FetchLike = (url, init) => {
        if (url.endsWith('/_refresh')) {
          return Promise.resolve({ status: 200, ok: true, text: () => Promise.resolve('') });
        }
        const key = url.includes('_update_by_query') ? 'by_query' : 'by_id';
        signals.set(key, init.signal);
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      };
      return { writer: new HttpProductIndexWriter('http://es:9200', 1000, fetchFn, { byQueryTimeoutMs: 20 }), signals };
    }

    it('should abort a by-query request at byQueryTimeoutMs while a by-id update keeps the default timeout', async () => {
      jest.useFakeTimers();
      const { writer, signals } = hanging();
      const byQuery = writer.renameSeller('s1', 'N');
      const byQueryOutcome = expect(byQuery).rejects.toMatchObject({ retryable: true });
      const byId = writer.upsertProduct(doc);
      const byIdOutcome = expect(byId).rejects.toMatchObject({ retryable: true });
      await jest.advanceTimersByTimeAsync(0);

      await jest.advanceTimersByTimeAsync(20);
      expect(signals.get('by_query')?.aborted).toBe(true);
      expect(signals.get('by_id')?.aborted).toBe(false);

      await jest.advanceTimersByTimeAsync(980);
      expect(signals.get('by_id')?.aborted).toBe(true);
      await byQueryOutcome;
      await byIdOutcome;
    });

    it('should default the by-query timeout to 60 seconds', async () => {
      jest.useFakeTimers();
      const signals: AbortSignal[] = [];
      const fetchFn: FetchLike = (url, init) => {
        if (url.endsWith('/_refresh')) {
          return Promise.resolve({ status: 200, ok: true, text: () => Promise.resolve('') });
        }
        signals.push(init.signal);
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        });
      };
      const writer = new HttpProductIndexWriter('http://es:9200', 1000, fetchFn);
      const outcome = expect(writer.renameSeller('s1', 'N')).rejects.toMatchObject({ retryable: true });
      await jest.advanceTimersByTimeAsync(59_999);
      expect(signals[0]?.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      expect(signals[0]?.aborted).toBe(true);
      await outcome;
    });
  });
});
