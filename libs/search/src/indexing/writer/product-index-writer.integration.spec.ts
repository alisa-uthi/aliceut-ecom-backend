import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

import { HttpProductIndexWriter } from './http-product-index-writer';
import type { OfferEntry, ProductDocument } from './product-index-writer';
import { HttpIndexAdmin } from '../../products-index/elasticsearch-index-admin';
import { PRODUCTS_INDEX, PRODUCTS_INDEX_DEFINITION } from '../../products-index/products-index.mapping';

const P = 'p-1';
const T1 = '2026-12-07T01:00:00.000Z';
const T2 = '2026-12-07T02:00:00.000Z';
const T3 = '2026-12-07T03:00:00.000Z';
const ELASTICSEARCH_IMAGE = 'docker.elastic.co/elasticsearch/elasticsearch:8.14.0'; // same as docker-compose.yml

let container: StartedTestContainer;
let node: string;
let writer: HttpProductIndexWriter;

const offer = (over: Partial<OfferEntry> & { offer_id: string }): OfferEntry => ({
  seller_profile_id: 'seller-a',
  seller_name: 'Seller A',
  seller_active: true,
  status: 'ACTIVE',
  native_currency_code: 'USD',
  amount: '10.0000',
  price_type: 'LIST',
  compare_at_amount: null,
  display_prices: { USD: '10.0000' },
  ...over,
});

const product = (over: Partial<ProductDocument> = {}): ProductDocument => ({
  product_id: P,
  title: 'Headphones',
  brand: 'Acme',
  description: null,
  category_id: 'cat-1',
  category_path: ['electronics', 'audio'],
  status: 'ACTIVE',
  created_at: '2026-12-07T00:00:00.000Z',
  images: [{ storage_key: 'k/1.jpg', position: 0 }],
  variants: [{ variant_id: 'v1', sku: 'SKU-1', attributes: { color: 'black' } }],
  ...over,
});

interface Fetched {
  _version: number;
  _source: Record<string, unknown>;
}
async function fetchDoc(id = P): Promise<Fetched | undefined> {
  const response = await fetch(`${node}/${PRODUCTS_INDEX}/_doc/${id}`);
  return response.status === 404 ? undefined : ((await response.json()) as Fetched);
}
async function source(id = P): Promise<Record<string, unknown>> {
  const doc = await fetchDoc(id);
  if (doc === undefined) {
    throw new Error(`document ${id} does not exist`);
  }
  return doc._source;
}
function offersOf(src: Record<string, unknown>): Array<Record<string, unknown>> {
  return (src['offers'] as Array<Record<string, unknown>> | undefined) ?? [];
}

beforeAll(async () => {
  container = await new GenericContainer(ELASTICSEARCH_IMAGE)
    .withExposedPorts(9200)
    .withEnvironment({ 'discovery.type': 'single-node', 'xpack.security.enabled': 'false', ES_JAVA_OPTS: '-Xms512m -Xmx512m' })
    .withWaitStrategy(Wait.forHttp('/_cluster/health?wait_for_status=yellow&timeout=60s', 9200).forStatusCode(200))
    .withStartupTimeout(240_000)
    .start();
  node = `http://${container.getHost()}:${container.getMappedPort(9200)}`;
  await new HttpIndexAdmin(node).createIndex(PRODUCTS_INDEX, PRODUCTS_INDEX_DEFINITION);
  writer = new HttpProductIndexWriter(node);
}, 300_000);

afterAll(async () => {
  await container.stop();
});

beforeEach(async () => {
  // a delete-by-query only sees refreshed documents, so refresh or the previous test's document survives
  await fetch(`${node}/${PRODUCTS_INDEX}/_refresh`, { method: 'POST' });
  await fetch(`${node}/${PRODUCTS_INDEX}/_delete_by_query?refresh=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: { match_all: {} } }),
  });
});

describe('products index writer against Elasticsearch', () => {
  it('should assemble one document from three domains arriving in any order', async () => {
    await writer.setAvailability(P, 'o1', 5, T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.upsertProduct(product());

    expect(await source()).toMatchObject({
      product_id: P,
      title: 'Headphones',
      status: 'ACTIVE',
      in_stock: true,
      lowest_offer_id: 'o1',
      lowest_offer_amount: '10.0000',
      lowest_offer_currency_code: 'USD',
      lowest_offer_price_type: 'LIST',
      display_prices: { USD: '10.0000' },
    });
    expect(offersOf(await source())).toEqual([expect.objectContaining({ offer_id: 'o1', available_qty: 5, seller_active: true })]);
  });

  it('should keep a co-seller entry and the inventory-owned quantity when one offer is replaced', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_profile_id: 'seller-a' }), T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o2', seller_profile_id: 'seller-b', amount: '8.0000', display_prices: { USD: '8.0000' } }), T1);
    await writer.setAvailability(P, 'o1', 3, T1);

    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_profile_id: 'seller-a', amount: '12.0000', display_prices: { USD: '12.0000' } }), T1);

    const offers = offersOf(await source());
    expect(offers).toHaveLength(2);
    expect(offers.find((o) => o['offer_id'] === 'o1')).toMatchObject({ amount: '12.0000', available_qty: 3 });
  });

  it('should pick the lowest USD display price, lose to a priced entry when a price is missing, and break ties on offer_id', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o-b', display_prices: { USD: '9.0000' }, amount: '9.0000' }), T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o-a', display_prices: { USD: '9.0000' }, amount: '9.0000' }), T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o-none', display_prices: {}, amount: '1.0000' }), T1);

    expect(await source()).toMatchObject({ lowest_offer_id: 'o-a', lowest_offer_amount: '9.0000' });
  });

  it('should recompute the rollups when a seller is suspended and again when reinstated', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_profile_id: 'seller-a', amount: '10.0000', display_prices: { USD: '10.0000' } }), T1);
    await writer.mergeOffer(
      P,
      offer({ offer_id: 'o2', seller_profile_id: 'seller-b', amount: '8.0000', display_prices: { USD: '8.0000' }, compare_at_amount: '12.0000', price_type: 'SALE' }),
      T1,
    );
    await writer.setAvailability(P, 'o2', 4, T1);
    expect(await source()).toMatchObject({ lowest_offer_id: 'o2', lowest_offer_price_type: 'SALE', lowest_offer_compare_at_amount: '12.0000', in_stock: true });

    await writer.setSellerActive(['o2'], false, T1);
    expect(await source()).toMatchObject({ lowest_offer_id: 'o1', in_stock: false, display_prices: { USD: '10.0000' } });

    await writer.setSellerActive(['o2'], true, T1);
    expect(await source()).toMatchObject({ lowest_offer_id: 'o2', in_stock: true });
  });

  it('should write absolute quantities and flip in_stock from the whole array, not from one offer', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o2', seller_profile_id: 'seller-b' }), T1);
    await writer.setAvailability(P, 'o1', 2, T1);
    await writer.setAvailability(P, 'o2', 6, T1);
    await writer.setAvailability(P, 'o1', 0, T1);
    expect(await source()).toMatchObject({ in_stock: true });

    await writer.setAvailability(P, 'o2', 0, T1);
    expect(await source()).toMatchObject({ in_stock: false });
  });

  it('should remove an entry and recompute, keeping the document when the last entry goes', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o2', seller_profile_id: 'seller-b', amount: '20.0000', display_prices: { USD: '20.0000' } }), T1);

    await writer.removeOffer(P, 'o1');
    expect(await source()).toMatchObject({ lowest_offer_id: 'o2' });

    await writer.removeOffer(P, 'o2');
    const after = await source();
    expect(offersOf(after)).toEqual([]);
    expect(after['in_stock']).toBe(false);
    expect(after['lowest_offer_id']).toBeUndefined();
    expect(after['display_prices']).toBeUndefined();
  });

  it('should neither create a document nor fail when a removal names a missing document', async () => {
    await expect(writer.removeOffer('ghost', 'o1')).resolves.toBeUndefined();
    expect(await fetchDoc('ghost')).toBeUndefined();
  });

  it('should delete a document and tolerate deleting it twice', async () => {
    await writer.upsertProduct(product());
    await writer.deleteProduct(P);
    expect(await fetchDoc()).toBeUndefined();
    await expect(writer.deleteProduct(P)).resolves.toBeUndefined();
  });

  it('should rename a seller only on its own entries', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_profile_id: 'seller-a', seller_name: 'Old' }), T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o2', seller_profile_id: 'seller-b', seller_name: 'Other' }), T1);

    await writer.renameSeller('seller-a', 'New Name');

    const offers = offersOf(await source());
    expect(offers.find((o) => o['offer_id'] === 'o1')).toMatchObject({ seller_name: 'New Name' });
    expect(offers.find((o) => o['offer_id'] === 'o2')).toMatchObject({ seller_name: 'Other' });
  });

  it('should convert display prices half-up at four decimals and leave other currencies alone', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1', native_currency_code: 'THB', amount: '100.0000', display_prices: { THB: '100.0000' } }), T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o2', seller_profile_id: 'seller-b', native_currency_code: 'USD', amount: '0.0001', display_prices: { USD: '0.0001' } }), T1);

    await writer.applyFxRates('THB', [{ currency_code: 'USD', rate: '0.02857143' }]);
    let offers = offersOf(await source());
    expect(offers.find((o) => o['offer_id'] === 'o1')).toMatchObject({ display_prices: { THB: '100.0000', USD: '2.8571' } });
    expect(offers.find((o) => o['offer_id'] === 'o2')).toMatchObject({ display_prices: { USD: '0.0001' } });

    await writer.applyFxRates('USD', [{ currency_code: 'THB', rate: '0.50000000' }]);
    offers = offersOf(await source());
    // 0.0001 x 0.5 = 0.00005, half-up at scale 4 is 0.0001 (half-even would give 0.0000)
    expect(offers.find((o) => o['offer_id'] === 'o2')).toMatchObject({ display_prices: { USD: '0.0001', THB: '0.0001' } });
  });

  it('should move lowest_offer_id when an FX update reprices the cheaper offer above the other', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o-thb', native_currency_code: 'THB', amount: '100.0000', display_prices: { THB: '100.0000', USD: '3.0000' } }), T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o-usd', seller_profile_id: 'seller-b', native_currency_code: 'USD', amount: '5.0000', display_prices: { USD: '5.0000' } }), T1);
    expect(await source()).toMatchObject({ lowest_offer_id: 'o-thb', lowest_offer_amount: '100.0000', lowest_offer_currency_code: 'THB' });

    // 100 THB x 0.1 = 10.0000 USD, now dearer than the 5.0000 USD offer
    await writer.applyFxRates('THB', [{ currency_code: 'USD', rate: '0.10000000' }]);

    expect(await source()).toMatchObject({ lowest_offer_id: 'o-usd', lowest_offer_amount: '5.0000', lowest_offer_currency_code: 'USD', display_prices: { USD: '5.0000' } });
  });

  it('should be idempotent when the same write is applied twice', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.setAvailability(P, 'o1', 4, T1);
    await writer.setAvailability(P, 'o1', 4, T1);
    expect(offersOf(await source())).toHaveLength(1);
  });

  it('should reject a field the mapping does not know with a non-retryable error', async () => {
    await expect(writer.upsertProduct({ ...product(), surprise: 1 } as ProductDocument)).rejects.toMatchObject({ retryable: false });
  });
});

describe('keeping the entry on deactivation and flagging', () => {
  it('should keep the stock of a deactivated offer so reactivating it needs no inventory event', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.setAvailability(P, 'o1', 5, T1);
    expect(await source()).toMatchObject({ in_stock: true });

    await writer.setOfferStatus(P, 'o1', 'INACTIVE', T2);
    const inactive = await source();
    expect(inactive).toMatchObject({ in_stock: false });
    expect(inactive['lowest_offer_id']).toBeUndefined();
    expect(offersOf(inactive)).toEqual([expect.objectContaining({ offer_id: 'o1', status: 'INACTIVE', available_qty: 5 })]);

    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T3);
    const active = await source();
    expect(active).toMatchObject({ in_stock: true, lowest_offer_id: 'o1' });
    expect(offersOf(active)).toEqual([expect.objectContaining({ status: 'ACTIVE', available_qty: 5 })]);
  });

  it('should keep a flagged entry out of the lowest-offer rollup', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o-cheap', amount: '5.0000', display_prices: { USD: '5.0000' } }), T1);
    await writer.mergeOffer(P, offer({ offer_id: 'o-dear', seller_profile_id: 'seller-b', amount: '9.0000', display_prices: { USD: '9.0000' } }), T1);
    expect(await source()).toMatchObject({ lowest_offer_id: 'o-cheap' });

    await writer.setOfferStatus(P, 'o-cheap', 'FLAGGED', T2);

    const after = await source();
    expect(after).toMatchObject({ lowest_offer_id: 'o-dear' });
    expect(offersOf(after).find((o) => o['offer_id'] === 'o-cheap')).toMatchObject({ status: 'FLAGGED' });
  });

  it('should do nothing when the status change names a missing document or entry', async () => {
    await expect(writer.setOfferStatus('ghost', 'o1', 'INACTIVE', T1)).resolves.toBeUndefined();
    expect(await fetchDoc('ghost')).toBeUndefined();

    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    const before = await fetchDoc();
    await expect(writer.setOfferStatus(P, 'missing', 'INACTIVE', T2)).resolves.toBeUndefined();
    expect((await fetchDoc())?._version).toBe(before?._version);
  });
});

describe('timestamp-guarded writes', () => {
  it('should not let a stale offer.changed re-enable a suspended seller', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.setSellerActive(['o1'], false, T2);

    await writer.mergeOffer(P, offer({ offer_id: 'o1', amount: '11.0000', seller_active: true }), T1);

    const entry = offersOf(await source())[0];
    expect(entry).toMatchObject({ seller_active: false, amount: '11.0000' });
  });

  it('should not let a stale offer.changed un-flag an offer, and let a newer one restore it', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.setOfferStatus(P, 'o1', 'FLAGGED', T2);

    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    expect(offersOf(await source())[0]).toMatchObject({ status: 'FLAGGED' });

    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T3);
    expect(offersOf(await source())[0]).toMatchObject({ status: 'ACTIVE' });
  });

  it('should ignore a stale seller event and apply a newer one', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.setSellerActive(['o1'], false, T2);
    await writer.setSellerActive(['o1'], true, T1);
    expect(offersOf(await source())[0]).toMatchObject({ seller_active: false });

    await writer.setSellerActive(['o1'], true, T3);
    expect(offersOf(await source())[0]).toMatchObject({ seller_active: true });
  });

  it('should ignore stale inventory, apply an equal-time write and a newer one', async () => {
    await writer.setAvailability(P, 'o1', 9, T2);
    await writer.setAvailability(P, 'o1', 3, T1);
    expect(offersOf(await source())[0]).toMatchObject({ available_qty: 9 });

    await writer.setAvailability(P, 'o1', 4, T2);
    expect(offersOf(await source())[0]).toMatchObject({ available_qty: 4 });

    await writer.setAvailability(P, 'o1', 7, T3);
    expect(offersOf(await source())[0]).toMatchObject({ available_qty: 7 });
  });

  it('should ignore a stale status write after a newer merge and leave the document untouched', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T2);
    const before = await fetchDoc();

    await writer.setOfferStatus(P, 'o1', 'FLAGGED', T1);

    const after = await fetchDoc();
    expect(offersOf(after?._source ?? {})[0]).toMatchObject({ status: 'ACTIVE' });
    expect(after?._version).toBe(before?._version);
  });

  it('should ignore a stale status write after a newer status write', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.setOfferStatus(P, 'o1', 'FLAGGED', T2);

    await writer.setOfferStatus(P, 'o1', 'INACTIVE', T1);

    expect(offersOf(await source())[0]).toMatchObject({ status: 'FLAGGED' });
  });

  it('should apply a status write carrying the same time as the stored one', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.setOfferStatus(P, 'o1', 'INACTIVE', T2);

    await writer.setOfferStatus(P, 'o1', 'FLAGGED', T2);

    expect(offersOf(await source())[0]).toMatchObject({ status: 'FLAGGED' });
  });

  it('should apply a seller event carrying the same time as the stored one', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T1);
    await writer.setSellerActive(['o1'], false, T2);

    await writer.setSellerActive(['o1'], true, T2);

    expect(offersOf(await source())[0]).toMatchObject({ seller_active: true });
  });

  it('should leave an identical document when the same event is applied twice', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T2);
    await writer.setAvailability(P, 'o1', 4, T2);
    await writer.setSellerActive(['o1'], false, T3);
    await writer.setOfferStatus(P, 'o1', 'FLAGGED', T3);
    const first = await source();

    await writer.mergeOffer(P, offer({ offer_id: 'o1' }), T2);
    await writer.setAvailability(P, 'o1', 4, T2);
    await writer.setSellerActive(['o1'], false, T3);
    await writer.setOfferStatus(P, 'o1', 'FLAGGED', T3);

    expect(await source()).toEqual(first);
  });

  it('should complete a stub entry created by an early inventory event when offer.changed arrives', async () => {
    await writer.setAvailability(P, 'o1', 6, T2);
    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_name: 'Seller A' }), T1);

    expect(offersOf(await source())).toEqual([
      expect.objectContaining({ offer_id: 'o1', seller_name: 'Seller A', status: 'ACTIVE', seller_active: true, available_qty: 6 }),
    ]);
    expect(await source()).toMatchObject({ in_stock: true, lowest_offer_id: 'o1' });
  });
});

describe('by-query scripts that change nothing', () => {
  async function version(): Promise<number> {
    const doc = await fetchDoc();
    if (doc === undefined) {
      throw new Error('document does not exist');
    }
    return doc._version;
  }

  it('should leave the document version unchanged when the same FX rates are applied twice', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1', native_currency_code: 'THB', amount: '100.0000', display_prices: { THB: '100.0000' } }), T1);
    const rates = [{ currency_code: 'USD', rate: '0.02857143' }];

    await writer.applyFxRates('THB', rates);
    const afterFirst = await version();
    expect(offersOf(await source())[0]).toMatchObject({ display_prices: { THB: '100.0000', USD: '2.8571' } });

    await writer.applyFxRates('THB', rates);
    expect(await version()).toBe(afterFirst);
  });

  it('should write again when an FX rate changes the converted value', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1', native_currency_code: 'THB', amount: '100.0000', display_prices: { THB: '100.0000' } }), T1);
    await writer.applyFxRates('THB', [{ currency_code: 'USD', rate: '0.02857143' }]);
    const afterFirst = await version();

    await writer.applyFxRates('THB', [{ currency_code: 'USD', rate: '0.03000000' }]);

    expect(await version()).toBeGreaterThan(afterFirst);
    expect(offersOf(await source())[0]).toMatchObject({ display_prices: { THB: '100.0000', USD: '3.0000' } });
  });

  it('should leave the document version unchanged when a seller is renamed to the name the entry already has', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_profile_id: 'seller-a', seller_name: 'Same' }), T1);
    const before = await version();

    await writer.renameSeller('seller-a', 'Same');

    expect(await version()).toBe(before);
  });

  it('should change the document version when a seller is renamed to a new name', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_profile_id: 'seller-a', seller_name: 'Old' }), T1);
    const before = await version();

    await writer.renameSeller('seller-a', 'New');

    expect(await version()).toBeGreaterThan(before);
    expect(offersOf(await source())[0]).toMatchObject({ seller_name: 'New' });
  });
});
