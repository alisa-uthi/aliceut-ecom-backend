import { HttpProductIndexWriter } from './http-product-index-writer';
import type { FetchLike } from '../elasticsearch-index-admin';
import type { OfferEntry, ProductDocument } from './product-index-writer';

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
    await writer.mergeOffer('p1', entry);

    const body = calls[0]?.body as { scripted_upsert: boolean; upsert: unknown; script: { params: Record<string, unknown> } };
    expect(body.scripted_upsert).toBe(true);
    expect(body.upsert).toEqual({});
    expect(body.script.params).toEqual({ product_id: 'p1', entry });
  });

  it('should script availability with scripted_upsert and the absolute quantity', async () => {
    const { writer, calls } = harness();
    await writer.setAvailability('p1', 'o1', 7);

    const body = calls[0]?.body as { scripted_upsert: boolean; script: { params: Record<string, unknown> } };
    expect(body.scripted_upsert).toBe(true);
    expect(body.script.params).toEqual({ product_id: 'p1', offer_id: 'o1', available_qty: 7 });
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
    await writer.setSellerActive([], false);
    expect(calls).toHaveLength(0);
  });

  it('should refresh before a by-query update so unrefreshed documents are visible', async () => {
    const { writer, calls } = harness();
    await writer.setSellerActive(['o1', 'o2'], false);

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST http://es:9200/products/_refresh',
      'POST http://es:9200/products/_update_by_query',
    ]);
    const body = calls[1]?.body as { query: unknown; script: { params: Record<string, unknown> } };
    expect(body.query).toEqual({ nested: { path: 'offers', query: { terms: { 'offers.offer_id': ['o1', 'o2'] } } } });
    expect(body.script.params).toEqual({ offer_ids: ['o1', 'o2'], active: false });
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
    await expect(writer.setSellerActive(['o1'], true)).rejects.toMatchObject({ retryable: true });
  });
});
