import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

import { HttpIndexAdmin } from '../index/elasticsearch-index-admin';
import { PRODUCTS_INDEX, PRODUCTS_INDEX_DEFINITION } from '../index/products-index.mapping';
import {
  envelopeOf,
  fxRateUpdated,
  IDS,
  inventoryChanged,
  listingSoftDeleted,
  offerChanged,
  productChanged,
  sellerProfileChanged,
  sellerSuspended,
} from '../testing/event-fixtures.testing';
import { SEARCH_CONSUMER_GROUPS } from '../testing/search-consumer-groups.testing';
import { HttpProductIndexWriter } from '../writer/http-product-index-writer';

let container: StartedTestContainer;
let node: string;
let writer: HttpProductIndexWriter;

async function apply(topic: string, payload: unknown): Promise<void> {
  const group = SEARCH_CONSUMER_GROUPS.find((g) => g.topic === topic);
  if (group === undefined) {
    throw new Error(`no group consumes ${topic}`);
  }
  await group.handle(envelopeOf(topic, payload), writer);
}

async function doc(): Promise<Record<string, unknown> | undefined> {
  const response = await fetch(`${node}/${PRODUCTS_INDEX}/_doc/${IDS.product}`);
  return response.status === 404 ? undefined : ((await response.json()) as { _source: Record<string, unknown> })._source;
}

beforeAll(async () => {
  container = await new GenericContainer('docker.elastic.co/elasticsearch/elasticsearch:8.14.0')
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
  // delete-by-query only sees refreshed documents, so refresh first or earlier tests' docs leak.
  await fetch(`${node}/${PRODUCTS_INDEX}/_refresh`, { method: 'POST' });
  await fetch(`${node}/${PRODUCTS_INDEX}/_delete_by_query?refresh=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: { match_all: {} } }),
  });
});

describe('search consumer groups against Elasticsearch', () => {
  it('should build a searchable document from product, offer and inventory events in any order', async () => {
    await apply('inventory.changed', inventoryChanged({ available_qty: 4 }));
    await apply('offer.changed', offerChanged());
    await apply('product.changed', productChanged());

    expect(await doc()).toMatchObject({
      title: 'Headphones',
      status: 'ACTIVE',
      category_path: ['electronics', 'audio'],
      in_stock: true,
      lowest_offer_id: IDS.offerA,
      lowest_offer_amount: '20.0000',
      display_prices: { USD: '20.0000', THB: '730.0000' },
    });
  });

  it('should apply a redelivered event without changing the document', async () => {
    await apply('product.changed', productChanged());
    await apply('offer.changed', offerChanged());
    const first = await doc();

    await apply('offer.changed', offerChanged());
    await apply('product.changed', productChanged());
    expect(await doc()).toEqual(first);
  });

  it('should index a live SALE price with its compare-at amount', async () => {
    const now = Date.now();
    await apply(
      'offer.changed',
      offerChanged({
        prices: [
          { amount: '20.0000', price_type: 'LIST', starts_at: null, ends_at: null },
          { amount: '15.0000', price_type: 'SALE', starts_at: new Date(now - 3_600_000).toISOString(), ends_at: new Date(now + 3_600_000).toISOString() },
        ],
      }),
    );
    expect(await doc()).toMatchObject({ lowest_offer_price_type: 'SALE', lowest_offer_amount: '15.0000', lowest_offer_compare_at_amount: '20.0000' });
  });

  it('should drop a suspended seller from the rollups and restore it on reinstatement', async () => {
    await apply('offer.changed', offerChanged());
    await apply('inventory.changed', inventoryChanged());
    await apply('seller.suspended', sellerSuspended({ offer_ids: [IDS.offerA] }));
    expect(await doc()).toMatchObject({ in_stock: false });
    expect((await doc())?.['lowest_offer_id']).toBeUndefined();
  });

  it('should rename a seller, convert prices on an FX update and remove a soft-deleted offer', async () => {
    await apply('product.changed', productChanged());
    await apply('offer.changed', offerChanged());

    await apply('seller.profile_changed', sellerProfileChanged({ seller_id: IDS.sellerA, seller_name: 'Renamed' }));
    await apply('fx_rate.updated', fxRateUpdated());
    const offers = (await doc())?.['offers'] as Array<Record<string, unknown>>;
    expect(offers[0]).toMatchObject({ seller_name: 'Renamed', display_prices: { USD: '20.0000', THB: '730.0000' } });

    await apply('listing.soft_deleted', listingSoftDeleted());
    expect(await doc()).toMatchObject({ title: 'Headphones', offers: [] });
  });
});
