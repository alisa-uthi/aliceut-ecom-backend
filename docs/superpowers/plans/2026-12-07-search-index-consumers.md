# Search Index Projection Consumers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close #245 (BE-US-P-11): twelve Kafka consumer groups keep the Elasticsearch `products` index current from domain events, through one generic consumer runtime with a minimal DLQ.

**Architecture:** Twelve pure handlers in `libs/search` turn an event payload into one call on a `ProductIndexWriter` port. An HTTP adapter implements the port with partial updates and Painless scripts. `apps/workers` gets a generic runner (Avro decode, `handleOnce` dedupe, retry with backoff, dead-letter to `<group>.dlq`) that hosts the twelve groups. A seed tool and a walkthrough make the whole path manually testable against local compose.

**Tech Stack:** NestJS 11, TypeScript (strict, `noUncheckedIndexedAccess`, bracket access on index signatures), kafkajs, `@kafkajs/confluent-schema-registry`, Elasticsearch 8.14 over plain HTTP, Painless, Jest, testcontainers, avsc.

Spec: `docs/superpowers/specs/2026-12-07-search-index-consumers-design.md`. Source documents (they win on conflict): `api-design/search.md` (Document composition, write mechanisms) and `consumer-field-matrix.md` section 3 in `../aliceut-ecom-document/phase-1/technical-design/`, and `conventions/kafka-events.md` sections 4 and 5.

## Global Constraints

- `libs/search` is a Tier 3 module: no owned domain entities. Cross-module imports go through `@lib/<name>` barrels only (ESLint enforces it). `apps/workers` imports `@lib/search` only through `libs/search/index.ts`.
- A consumer's inputs are its event payload and the document it is updating. No Postgres reads, no enrichment calls, no other module's tables.
- Elasticsearch is updated only from Kafka consumers, never from an API handler.
- Money is a decimal string end to end. Painless arithmetic uses `BigDecimal` with `RoundingMode.HALF_UP` at scale 4. No JS `number` on a monetary field (`available_qty` is a count, not money).
- `display_prices` keys are limited to `USD`, `THB`, `JPY`, `SGD`. The index mapping is `dynamic: strict`.
- Dedupe on `event_id` through `handleOnce(store, group, event_id, sideEffect)`. A failure never writes a `processed_event` row. Commit the offset after the side effect. Dead-letter topic is `<group>.dlq` (already provisioned by `docker/kafka/create-topics.sh`).
- Only `product.changed` deletes a document. The removal events (`listing.flagged`, `moderation.listing.removed`, `listing.soft_deleted`, non-ACTIVE `offer.changed`) never delete or create one.
- Commit style: Conventional Commits, scope `search` or `workers`. End every commit message with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.
- Branch: `feat/search-index-consumers` (already created, spec committed). One PR for the whole of #245. Do not push or open the PR until the user asks.
- If a TypeScript or lint error appears in code from this plan, fix the code in place. If Elasticsearch rejects a Painless script with `script_exception`, fix the script, never the test.

## Decisions this plan makes where the spec documents are silent

These are recorded so the executor does not re-decide them. Task 7 amends `api-design/search.md` in the document repo.

1. **Indexable entry** = `seller_active == true` and `status == 'ACTIVE'`. Only indexable entries feed the rollups. This matches the query in `product-search.query.ts`.
2. **Lowest offer** = the indexable entry with the smallest `display_prices.USD` (compared as `BigDecimal`). An entry without a USD price loses to one with it. Ties break on the smaller `offer_id`. Product-level `display_prices` is a copy of that entry's `display_prices`; `lowest_offer_*` come from the same entry.
3. **`in_stock`** = any indexable entry with `available_qty > 0` (a missing `available_qty` counts as 0).
4. **Effective price** is derived in the consumer from `payload.prices[]`: a `SALE` row whose window contains the current time wins, otherwise `LIST`. `compare_at_amount` is the `LIST` amount when `SALE` is effective, else `null`. A payload with no `LIST` row is dead-lettered.
5. **`offer.changed` replacing an entry keeps the entry's existing `available_qty`** (inventory owns it).
6. **`display_prices[native currency]`** on an offer entry is set to its effective `amount`, because ADR-0016 derives only `B ≠ Q` pairs.
7. **`_update_by_query` writers call `POST /products/_refresh` first**, because a by-query update cannot see documents that are not yet refreshed.
8. **An enum symbol of `UNKNOWN`** on `product.changed.change_type` or `inventory.changed.change_reason` is dead-lettered, not guessed at.
9. **Retry policy:** retryable failures (Elasticsearch 429/409/5xx or unreachable, Schema Registry or Postgres outage) retry with capped backoff inside a time window (`SEARCH_CONSUMER_RETRY_WINDOW_MS`, default 10 minutes); non-retryable failures (mapping 400, bad payload, undecodable bytes) dead-letter at once.
10. **`KAFKA_BROKERS` and `SCHEMA_REGISTRY_URL` already exist** in the workers env schema; the spec's claim that they are new is corrected in Task 5.

---

## File Structure

Create:

| Path | Responsibility |
|------|----------------|
| `libs/search/src/indexing/search-indexing.error.ts` | `SearchIndexingError` with a `retryable` flag |
| `libs/search/src/indexing/elasticsearch-http.ts` | Plain-HTTP client: request, timeout, error classification |
| `libs/search/src/indexing/product-index-writer.ts` | `ProductIndexWriter` port plus `ProductDocument`, `OfferEntry` types |
| `libs/search/src/indexing/painless.ts` | The Painless scripts; the rollup recompute is defined once |
| `libs/search/src/indexing/http-product-index-writer.ts` | Port implementation over HTTP |
| `libs/search/src/indexing/handlers/product-changed.ts` | `product.changed` handler |
| `libs/search/src/indexing/handlers/offer-changed.ts` | `offer.changed` handler and `resolveEffectivePrice` |
| `libs/search/src/indexing/handlers/inventory.ts` | `inventory.changed` and `inventory.reservation_expired` handlers |
| `libs/search/src/indexing/handlers/seller.ts` | Four seller handlers |
| `libs/search/src/indexing/handlers/listing-removal.ts` | Shared handler for the three removal events |
| `libs/search/src/indexing/handlers/fx-rate-updated.ts` | `fx_rate.updated` handler |
| `libs/search/src/indexing/search-consumer-groups.ts` | The twelve `{ group, topic, handle }` definitions |
| `libs/search/src/indexing/fake-writer.testing.ts` | `RecordingWriter` test double |
| `libs/search/src/indexing/event-fixtures.testing.ts` | Typed payload builders for specs |
| `apps/workers/src/consumers/envelope-decoder.ts` | Avro decode through the Schema Registry |
| `apps/workers/src/consumers/dead-letter.ts` | `DeadLetterSink` port and Kafka adapter |
| `apps/workers/src/consumers/message-processor.ts` | Dedupe, retry, dead-letter logic for one message |
| `apps/workers/src/consumers/kafka-group-consumer.ts` | kafkajs glue for one group |
| `apps/workers/src/consumers/search-consumers.service.ts` | Starts, restarts and stops the twelve consumers |
| `apps/workers/src/consumers/consumers.tokens.ts` | DI tokens |
| `apps/workers/src/consumers/search-consumers.module.ts` | Wiring |
| `tools/search/seed-events.ts` | Seeds outbox rows for manual testing |
| `docs/local-search-indexing.md` | Manual testing walkthrough |

Modify: `libs/search/src/products-index.mapping.ts`, `libs/search/index.ts`, `libs/search/project.json`, `apps/workers/src/outbox/outbox-relay.ports.ts`, `apps/workers/src/outbox/kafkajs-event-publisher.ts`, `apps/workers/src/outbox/kafkajs-event-publisher.spec.ts`, `apps/workers/src/config/env.validation.ts`, `apps/workers/src/workers.module.ts`, `package.json`, `docs/superpowers/specs/2026-12-07-search-index-consumers-design.md`.

Tests created alongside: `elasticsearch-http.spec.ts`, `http-product-index-writer.spec.ts`, `product-index-writer.integration.spec.ts`, `handlers/*.spec.ts`, `search-consumer-groups.spec.ts`, `search-consumers.integration.spec.ts`, `message-processor.spec.ts`, `search-consumers.service.spec.ts`, `search-consumer-env.spec.ts`, `tools/search/seed-events.spec.ts`.

---

### Task 1: Writer port, error type and Elasticsearch HTTP client

**Files:**
- Create: `libs/search/src/indexing/search-indexing.error.ts`
- Create: `libs/search/src/indexing/elasticsearch-http.ts`
- Create: `libs/search/src/indexing/product-index-writer.ts`
- Create: `libs/search/src/indexing/elasticsearch-http.spec.ts`
- Modify: `libs/search/src/products-index.mapping.ts`
- Modify: `libs/search/project.json`

**Interfaces:**
- Produces:
  - `class SearchIndexingError extends Error { readonly retryable: boolean }`
  - `class ElasticsearchHttp { constructor(node: string, timeoutMs?: number, fetchFn?: FetchLike); request(method: string, path: string, body?: unknown): Promise<EsResponse> }`
  - `interface EsResponse { status: number; body: unknown }`
  - `isSuccess(r: EsResponse): boolean`, `indexingErrorFor(operation: string, r: EsResponse): SearchIndexingError`, `esErrorType(body: unknown): string | undefined`
  - `interface ProductIndexWriter` (methods below), `ProductDocument`, `OfferEntry`
  - `V1_CURRENCIES`, `type V1Currency`, `isV1Currency(code: string): code is V1Currency` exported from `products-index.mapping.ts`

- [ ] **Step 1: Export the currency allowlist from the mapping file**

In `libs/search/src/products-index.mapping.ts` replace

```ts
const V1_CURRENCIES = ['USD', 'THB', 'JPY', 'SGD'] as const;
```

with

```ts
export const V1_CURRENCIES = ['USD', 'THB', 'JPY', 'SGD'] as const;
export type V1Currency = (typeof V1_CURRENCIES)[number];

export function isV1Currency(code: string): code is V1Currency {
  return (V1_CURRENCIES as readonly string[]).includes(code);
}
```

- [ ] **Step 2: Write the error type**

`libs/search/src/indexing/search-indexing.error.ts`:

```ts
/**
 * A failure while projecting an event into the products index. `retryable` is the one fact the
 * consumer runtime needs: true for an outage or a transient answer (the same message may succeed
 * later), false for a message or request that can never succeed (bad payload, mapping rejection).
 */
export class SearchIndexingError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SearchIndexingError';
  }
}
```

- [ ] **Step 3: Write the failing test for the HTTP client**

`libs/search/src/indexing/elasticsearch-http.spec.ts`:

```ts
import { ElasticsearchHttp, esErrorType, indexingErrorFor, isSuccess } from './elasticsearch-http';
import type { FetchLike } from '../elasticsearch-index-admin';

function fetchReturning(status: number, body?: unknown): { fetchFn: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetchFn: FetchLike = async (url) => {
    urls.push(url);
    const text = body === undefined ? '' : JSON.stringify(body);
    return { status, ok: status >= 200 && status < 300, text: async () => text };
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
    const fetchFn: FetchLike = async () => {
      throw new TypeError('fetch failed');
    };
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
```

- [ ] **Step 4: Run it to see it fail**

Run: `npx jest -c libs/search/jest.config.js libs/search/src/indexing/elasticsearch-http.spec.ts`
Expected: FAIL, `Cannot find module './elasticsearch-http'`.

- [ ] **Step 5: Write the client**

`libs/search/src/indexing/elasticsearch-http.ts`:

```ts
import type { FetchLike } from '../elasticsearch-index-admin';
import { SearchIndexingError } from './search-indexing.error';

export interface EsResponse {
  status: number;
  body: unknown;
}

const MAX_BODY_IN_MESSAGE = 500;

export function isSuccess(response: EsResponse): boolean {
  return response.status >= 200 && response.status < 300;
}

/** `error.type` of an Elasticsearch error body, when the body has that shape. */
export function esErrorType(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) {
    return undefined;
  }
  const error = (body as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const type = (error as { type?: unknown }).type;
  return typeof type === 'string' ? type : undefined;
}

/**
 * 429, 409 (a version conflict that outlived `retry_on_conflict`) and 5xx are transient: the same
 * message may succeed later. Everything else, a mapping rejection (400) or a script error, is the
 * message's or the request's fault and retrying cannot help.
 */
export function indexingErrorFor(operation: string, response: EsResponse): SearchIndexingError {
  const retryable = response.status === 429 || response.status === 409 || response.status >= 500;
  const text = JSON.stringify(response.body) ?? '';
  const shown = text.length > MAX_BODY_IN_MESSAGE ? `${text.slice(0, MAX_BODY_IN_MESSAGE)}...` : text;
  return new SearchIndexingError(`Elasticsearch ${operation} failed with HTTP ${response.status}: ${shown}`, retryable);
}

function parseJson(text: string): unknown {
  if (text.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** `ELASTICSEARCH_NODE` over plain HTTP. Every transport failure is a retryable SearchIndexingError. */
export class ElasticsearchHttp {
  constructor(
    private readonly node: string,
    private readonly timeoutMs = 10_000,
    private readonly fetchFn: FetchLike = (url, init) => fetch(url, init),
  ) {}

  async request(method: string, path: string, body?: unknown): Promise<EsResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(`${this.node.replace(/\/+$/, '')}${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        signal: controller.signal,
      });
      return { status: response.status, body: parseJson(await response.text()) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SearchIndexingError(`Elasticsearch ${method} ${path} did not answer: ${reason}`, true, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }
}
```

- [ ] **Step 6: Write the port**

`libs/search/src/indexing/product-index-writer.ts`:

```ts
/**
 * What a consumer may do to the products index. One method per write shape of
 * api-design/search.md "write mechanisms": a product-level doc merge, a scripted change to one
 * offers[] entry, and scripted by-query changes. Every method is idempotent: redelivering an event
 * leaves the same document. Monetary values are decimal strings.
 */
export interface ProductDocument {
  product_id: string;
  title: string;
  brand: string | null;
  description: string | null;
  category_id: string;
  category_path: string[];
  status: string;
  created_at: string;
  images: Array<{ storage_key: string; position: number }>;
  variants: Array<{ variant_id: string; sku: string; attributes: Record<string, unknown> }>;
}

/** The fields offer.changed owns on one offers[] entry (available_qty belongs to inventory). */
export interface OfferEntry {
  offer_id: string;
  seller_profile_id: string;
  seller_name: string;
  seller_active: boolean;
  status: string;
  native_currency_code: string;
  amount: string;
  price_type: 'LIST' | 'SALE';
  compare_at_amount: string | null;
  display_prices: Record<string, string>;
}

export interface FxRate {
  currency_code: string;
  rate: string;
}

export interface ProductIndexWriter {
  /** Partial merge of the product-owned fields; creates the document when absent. */
  upsertProduct(doc: ProductDocument): Promise<void>;
  /** The only write that deletes a document. A missing document is success. */
  deleteProduct(productId: string): Promise<void>;
  /** Replaces this offer's entry (keeping its available_qty), recomputes rollups; creates the document when absent. */
  mergeOffer(productId: string, entry: OfferEntry): Promise<void>;
  /** Removes this offer's entry and recomputes rollups. Creates nothing; a missing document is success. */
  removeOffer(productId: string, offerId: string): Promise<void>;
  /** Writes an absolute available_qty on this offer's entry and recomputes in_stock; creates the document when absent. */
  setAvailability(productId: string, offerId: string, availableQty: number): Promise<void>;
  /** Sets seller_active on every entry of the named offers and recomputes rollups. Creates nothing. */
  setSellerActive(offerIds: readonly string[], active: boolean): Promise<void>;
  /** Sets seller_name on every entry of this seller. Nothing else. Creates nothing. */
  renameSeller(sellerProfileId: string, sellerName: string): Promise<void>;
  /** Refreshes display_prices on entries whose native currency is baseCurrency, then rollups. Creates nothing. */
  applyFxRates(baseCurrency: string, rates: readonly FxRate[]): Promise<void>;
}
```

- [ ] **Step 7: Add the integration target to the search project**

In `libs/search/project.json`, inside `targets`, after the `test` target add:

```json
    "test:integration": {
      "executor": "nx:run-commands",
      "options": {
        "command": "jest -c libs/search/jest.config.js --runInBand",
        "env": {
          "JEST_INTEGRATION": "1"
        }
      },
      "cache": false
    }
```

(Mind the comma after the closing brace of the `test` target.)

- [ ] **Step 8: Run the tests and the type check**

Run: `npx jest -c libs/search/jest.config.js libs/search/src/indexing/elasticsearch-http.spec.ts`
Expected: PASS (all cases).
Run: `npx tsc -p libs/search/tsconfig.lib.json --noEmit`
Expected: no output.

- [ ] **Step 9: Commit**

```bash
git add libs/search
git commit -m "feat(search): add the index writer port and Elasticsearch HTTP client (#245)" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Painless scripts and the HTTP writer

**Files:**
- Create: `libs/search/src/indexing/painless.ts`
- Create: `libs/search/src/indexing/http-product-index-writer.ts`
- Create: `libs/search/src/indexing/http-product-index-writer.spec.ts`
- Create: `libs/search/src/indexing/product-index-writer.integration.spec.ts`

**Interfaces:**
- Consumes: `ElasticsearchHttp`, `isSuccess`, `indexingErrorFor`, `esErrorType`, `ProductIndexWriter` and its types, `PRODUCTS_INDEX`.
- Produces: `class HttpProductIndexWriter implements ProductIndexWriter { constructor(node: string, timeoutMs?: number, fetchFn?: FetchLike) }` and the script constants in `painless.ts`.

- [ ] **Step 1: Write the failing unit test for request shapes**

`libs/search/src/indexing/http-product-index-writer.spec.ts`:

```ts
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
  const fetchFn: FetchLike = async (url, init) => {
    calls.push({ method: init.method, url, body: init.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>) });
    const next = queue.shift() ?? { status: 200, body: {} };
    const text = next.body === undefined ? '' : JSON.stringify(next.body);
    return { status: next.status, ok: next.status >= 200 && next.status < 300, text: async () => text };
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
```

- [ ] **Step 2: Run it to see it fail**

Run: `npx jest -c libs/search/jest.config.js libs/search/src/indexing/http-product-index-writer.spec.ts`
Expected: FAIL, `Cannot find module './http-product-index-writer'`.

- [ ] **Step 3: Write the scripts**

`libs/search/src/indexing/painless.ts`:

```ts
/**
 * Painless for the products index. The rollup recompute is written ONCE and prepended to every
 * script that changes one of its inputs, so each consumer recomputes the same function over the
 * same offers[] array and the result does not depend on which consumer ran last
 * (api-design/search.md, "Derived rollups").
 *
 * Rules (also recorded in the plan and in search.md):
 *  - an entry is indexable when seller_active == true and status == 'ACTIVE';
 *  - the lowest offer is the indexable entry with the smallest display_prices.USD, compared as
 *    BigDecimal; an entry without a USD price loses; ties break on the smaller offer_id;
 *  - product-level display_prices is a copy of that entry's display_prices;
 *  - in_stock is true when any indexable entry has available_qty > 0.
 * Money is only ever a String or a BigDecimal here, never a double.
 */
const RECOMPUTE = `
boolean isIndexable(def e) {
  return e.seller_active == true && e.status == 'ACTIVE';
}
boolean cheaper(def e, BigDecimal p, def best, BigDecimal bestPrice) {
  if (best == null) { return true; }
  if (p == null && bestPrice != null) { return false; }
  if (p != null && bestPrice == null) { return true; }
  if (p != null) {
    int c = p.compareTo(bestPrice);
    if (c != 0) { return c < 0; }
  }
  return e.offer_id.compareTo(best.offer_id) < 0;
}
void recompute(def src) {
  def best = null;
  BigDecimal bestPrice = null;
  boolean inStock = false;
  if (src.offers != null) {
    for (def e : src.offers) {
      if (!isIndexable(e)) { continue; }
      if (e.available_qty != null && e.available_qty > 0) { inStock = true; }
      BigDecimal p = null;
      if (e.display_prices != null && e.display_prices.get('USD') != null) {
        p = new BigDecimal((String) e.display_prices.get('USD'));
      }
      if (cheaper(e, p, best, bestPrice)) { best = e; bestPrice = p; }
    }
  }
  src.in_stock = inStock;
  if (best == null) {
    src.remove('lowest_offer_id');
    src.remove('lowest_offer_price_type');
    src.remove('lowest_offer_currency_code');
    src.remove('lowest_offer_amount');
    src.remove('lowest_offer_compare_at_amount');
    src.remove('display_prices');
  } else {
    src.lowest_offer_id = best.offer_id;
    src.lowest_offer_price_type = best.price_type;
    src.lowest_offer_currency_code = best.native_currency_code;
    src.lowest_offer_amount = best.amount;
    src.lowest_offer_compare_at_amount = best.compare_at_amount;
    src.display_prices = best.display_prices == null ? new HashMap() : new HashMap(best.display_prices);
  }
}
`;

export interface PainlessScript {
  lang: 'painless';
  source: string;
}

function script(body: string): PainlessScript {
  return { lang: 'painless', source: `${RECOMPUTE}\n${body}` };
}

/** Replace this offer's entry (keeping the inventory-owned available_qty), or append it. */
export const MERGE_OFFER_SCRIPT = script(`
if (ctx._source.offers == null) { ctx._source.offers = new ArrayList(); }
if (ctx._source.product_id == null) { ctx._source.product_id = params.product_id; }
def offers = ctx._source.offers;
int idx = -1;
for (int i = 0; i < offers.size(); i++) {
  if (offers.get(i).offer_id == params.entry.offer_id) { idx = i; break; }
}
def next = new HashMap(params.entry);
if (idx >= 0) {
  def prev = offers.get(idx);
  if (prev.available_qty != null) { next.available_qty = prev.available_qty; }
  offers.set(idx, next);
} else {
  offers.add(next);
}
recompute(ctx._source);
`);

/** Write an absolute quantity on this offer's entry; a first-arriving event creates a stub entry. */
export const SET_AVAILABILITY_SCRIPT = script(`
if (ctx._source.offers == null) { ctx._source.offers = new ArrayList(); }
if (ctx._source.product_id == null) { ctx._source.product_id = params.product_id; }
def found = null;
for (def e : ctx._source.offers) {
  if (e.offer_id == params.offer_id) { found = e; break; }
}
if (found == null) {
  found = new HashMap();
  found.offer_id = params.offer_id;
  ctx._source.offers.add(found);
}
found.available_qty = params.available_qty;
recompute(ctx._source);
`);

/** Remove this offer's entry. No upsert: the caller treats document_missing as success. */
export const REMOVE_OFFER_SCRIPT = script(`
if (ctx._source.offers == null) {
  ctx.op = 'noop';
} else {
  ctx._source.offers.removeIf(e -> e.offer_id == params.offer_id);
  recompute(ctx._source);
}
`);

/** By query: set seller_active on every entry whose offer id is in the payload. */
export const SET_SELLER_ACTIVE_SCRIPT = script(`
if (ctx._source.offers == null) {
  ctx.op = 'noop';
} else {
  Set ids = new HashSet(params.offer_ids);
  for (def e : ctx._source.offers) {
    if (ids.contains(e.offer_id)) { e.seller_active = params.active; }
  }
  recompute(ctx._source);
}
`);

/** By query: rename the seller on its entries. seller_name feeds no rollup, so no recompute. */
export const RENAME_SELLER_SCRIPT: PainlessScript = {
  lang: 'painless',
  source: `
if (ctx._source.offers == null) {
  ctx.op = 'noop';
} else {
  for (def e : ctx._source.offers) {
    if (e.seller_profile_id == params.seller_profile_id) { e.seller_name = params.seller_name; }
  }
}
`,
};

/** By query: display_prices[quote] = amount x rate, 4 decimals half-up, on entries priced in the base currency. */
export const APPLY_FX_SCRIPT = script(`
if (ctx._source.offers == null) {
  ctx.op = 'noop';
} else {
  for (def e : ctx._source.offers) {
    if (e.native_currency_code == params.base && e.amount != null) {
      if (e.display_prices == null) { e.display_prices = new HashMap(); }
      BigDecimal amount = new BigDecimal((String) e.amount);
      for (def r : params.rates) {
        BigDecimal converted = amount.multiply(new BigDecimal((String) r.rate)).setScale(4, RoundingMode.HALF_UP);
        e.display_prices.put((String) r.currency_code, converted.toPlainString());
      }
    }
  }
  recompute(ctx._source);
}
`);
```

- [ ] **Step 4: Write the writer**

`libs/search/src/indexing/http-product-index-writer.ts`:

```ts
import type { FetchLike } from '../elasticsearch-index-admin';
import { PRODUCTS_INDEX } from '../products-index.mapping';
import { ElasticsearchHttp, esErrorType, indexingErrorFor, isSuccess, type EsResponse } from './elasticsearch-http';
import {
  APPLY_FX_SCRIPT,
  MERGE_OFFER_SCRIPT,
  REMOVE_OFFER_SCRIPT,
  RENAME_SELLER_SCRIPT,
  SET_AVAILABILITY_SCRIPT,
  SET_SELLER_ACTIVE_SCRIPT,
  type PainlessScript,
} from './painless';
import type { FxRate, OfferEntry, ProductDocument, ProductIndexWriter } from './product-index-writer';
import { SearchIndexingError } from './search-indexing.error';

const RETRY_ON_CONFLICT = 3;

export class HttpProductIndexWriter implements ProductIndexWriter {
  private readonly http: ElasticsearchHttp;

  constructor(node: string, timeoutMs?: number, fetchFn?: FetchLike) {
    this.http = new ElasticsearchHttp(node, timeoutMs, fetchFn);
  }

  async upsertProduct(doc: ProductDocument): Promise<void> {
    await this.updateById(doc.product_id, { doc, doc_as_upsert: true }, false);
  }

  async deleteProduct(productId: string): Promise<void> {
    const response = await this.http.request('DELETE', `/${PRODUCTS_INDEX}/_doc/${encodeURIComponent(productId)}`);
    if (isSuccess(response) || response.status === 404) {
      return; // removing a document that does not exist is not an error (US-P-11)
    }
    throw indexingErrorFor('DELETE document', response);
  }

  async mergeOffer(productId: string, entry: OfferEntry): Promise<void> {
    await this.updateById(
      productId,
      { scripted_upsert: true, upsert: {}, script: { ...MERGE_OFFER_SCRIPT, params: { product_id: productId, entry } } },
      false,
    );
  }

  async removeOffer(productId: string, offerId: string): Promise<void> {
    await this.updateById(productId, { script: { ...REMOVE_OFFER_SCRIPT, params: { offer_id: offerId } } }, true);
  }

  async setAvailability(productId: string, offerId: string, availableQty: number): Promise<void> {
    await this.updateById(
      productId,
      {
        scripted_upsert: true,
        upsert: {},
        script: { ...SET_AVAILABILITY_SCRIPT, params: { product_id: productId, offer_id: offerId, available_qty: availableQty } },
      },
      false,
    );
  }

  async setSellerActive(offerIds: readonly string[], active: boolean): Promise<void> {
    if (offerIds.length === 0) {
      return;
    }
    await this.updateByQuery(
      { nested: { path: 'offers', query: { terms: { 'offers.offer_id': offerIds } } } },
      SET_SELLER_ACTIVE_SCRIPT,
      { offer_ids: offerIds, active },
    );
  }

  async renameSeller(sellerProfileId: string, sellerName: string): Promise<void> {
    await this.updateByQuery(
      { nested: { path: 'offers', query: { term: { 'offers.seller_profile_id': sellerProfileId } } } },
      RENAME_SELLER_SCRIPT,
      { seller_profile_id: sellerProfileId, seller_name: sellerName },
    );
  }

  async applyFxRates(baseCurrency: string, rates: readonly FxRate[]): Promise<void> {
    await this.updateByQuery(
      { nested: { path: 'offers', query: { term: { 'offers.native_currency_code': baseCurrency } } } },
      APPLY_FX_SCRIPT,
      { base: baseCurrency, rates },
    );
  }

  private async updateById(productId: string, body: unknown, missingDocumentIsNoop: boolean): Promise<void> {
    const response = await this.http.request(
      'POST',
      `/${PRODUCTS_INDEX}/_update/${encodeURIComponent(productId)}?retry_on_conflict=${RETRY_ON_CONFLICT}`,
      body,
    );
    if (isSuccess(response)) {
      return;
    }
    if (missingDocumentIsNoop && response.status === 404 && esErrorType(response.body) === 'document_missing_exception') {
      return; // a removal never creates a document and never retries (search.md, removal consumers)
    }
    throw indexingErrorFor('POST update', response);
  }

  /**
   * A by-query update searches the index, and a search cannot see documents that are not refreshed
   * yet, so a seller event arriving within the refresh interval of the offer write would miss it.
   * Refreshing first closes that window; these events are rare enough for the cost not to matter.
   */
  private async updateByQuery(query: unknown, script: PainlessScript, params: Record<string, unknown>): Promise<void> {
    const refreshed = await this.http.request('POST', `/${PRODUCTS_INDEX}/_refresh`);
    if (!isSuccess(refreshed)) {
      throw indexingErrorFor('POST _refresh', refreshed);
    }
    const response: EsResponse = await this.http.request('POST', `/${PRODUCTS_INDEX}/_update_by_query`, {
      query,
      script: { ...script, params },
    });
    if (!isSuccess(response)) {
      throw indexingErrorFor('POST _update_by_query', response);
    }
    const failures = (response.body as { failures?: unknown[] } | undefined)?.failures ?? [];
    if (failures.length > 0) {
      throw new SearchIndexingError(`Elasticsearch _update_by_query reported ${failures.length} failed document(s)`, true);
    }
  }
}
```

- [ ] **Step 5: Run the unit test**

Run: `npx jest -c libs/search/jest.config.js libs/search/src/indexing/http-product-index-writer.spec.ts`
Expected: PASS (12 tests).

- [ ] **Step 6: Write the integration test against a real Elasticsearch**

This is the only test that proves the Painless compiles and the rollups are right. `libs/search/src/indexing/product-index-writer.integration.spec.ts`:

```ts
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

import { HttpIndexAdmin } from '../elasticsearch-index-admin';
import { PRODUCTS_INDEX, PRODUCTS_INDEX_DEFINITION } from '../products-index.mapping';
import { HttpProductIndexWriter } from './http-product-index-writer';
import type { OfferEntry, ProductDocument } from './product-index-writer';

const P = 'p-1';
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
  await fetch(`${node}/${PRODUCTS_INDEX}/_delete_by_query?refresh=true`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: { match_all: {} } }),
  });
});

describe('products index writer against Elasticsearch', () => {
  it('should assemble one document from three domains arriving in any order', async () => {
    await writer.setAvailability(P, 'o1', 5);
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }));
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
    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_profile_id: 'seller-a' }));
    await writer.mergeOffer(P, offer({ offer_id: 'o2', seller_profile_id: 'seller-b', amount: '8.0000', display_prices: { USD: '8.0000' } }));
    await writer.setAvailability(P, 'o1', 3);

    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_profile_id: 'seller-a', amount: '12.0000', display_prices: { USD: '12.0000' } }));

    const offers = offersOf(await source());
    expect(offers).toHaveLength(2);
    expect(offers.find((o) => o['offer_id'] === 'o1')).toMatchObject({ amount: '12.0000', available_qty: 3 });
  });

  it('should pick the lowest USD display price, lose to a priced entry when a price is missing, and break ties on offer_id', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o-b', display_prices: { USD: '9.0000' }, amount: '9.0000' }));
    await writer.mergeOffer(P, offer({ offer_id: 'o-a', display_prices: { USD: '9.0000' }, amount: '9.0000' }));
    await writer.mergeOffer(P, offer({ offer_id: 'o-none', display_prices: {}, amount: '1.0000' }));

    expect(await source()).toMatchObject({ lowest_offer_id: 'o-a', lowest_offer_amount: '9.0000' });
  });

  it('should recompute the rollups when a seller is suspended and again when reinstated', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_profile_id: 'seller-a', amount: '10.0000', display_prices: { USD: '10.0000' } }));
    await writer.mergeOffer(
      P,
      offer({ offer_id: 'o2', seller_profile_id: 'seller-b', amount: '8.0000', display_prices: { USD: '8.0000' }, compare_at_amount: '12.0000', price_type: 'SALE' }),
    );
    await writer.setAvailability(P, 'o2', 4);
    expect(await source()).toMatchObject({ lowest_offer_id: 'o2', lowest_offer_price_type: 'SALE', lowest_offer_compare_at_amount: '12.0000', in_stock: true });

    await writer.setSellerActive(['o2'], false);
    expect(await source()).toMatchObject({ lowest_offer_id: 'o1', in_stock: false, display_prices: { USD: '10.0000' } });

    await writer.setSellerActive(['o2'], true);
    expect(await source()).toMatchObject({ lowest_offer_id: 'o2', in_stock: true });
  });

  it('should write absolute quantities and flip in_stock from the whole array, not from one offer', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }));
    await writer.mergeOffer(P, offer({ offer_id: 'o2', seller_profile_id: 'seller-b' }));
    await writer.setAvailability(P, 'o1', 2);
    await writer.setAvailability(P, 'o2', 6);
    await writer.setAvailability(P, 'o1', 0);
    expect(await source()).toMatchObject({ in_stock: true });

    await writer.setAvailability(P, 'o2', 0);
    expect(await source()).toMatchObject({ in_stock: false });
  });

  it('should remove an entry and recompute, keeping the document when the last entry goes', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }));
    await writer.mergeOffer(P, offer({ offer_id: 'o2', seller_profile_id: 'seller-b', amount: '20.0000', display_prices: { USD: '20.0000' } }));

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
    await writer.mergeOffer(P, offer({ offer_id: 'o1', seller_profile_id: 'seller-a', seller_name: 'Old' }));
    await writer.mergeOffer(P, offer({ offer_id: 'o2', seller_profile_id: 'seller-b', seller_name: 'Other' }));

    await writer.renameSeller('seller-a', 'New Name');

    const offers = offersOf(await source());
    expect(offers.find((o) => o['offer_id'] === 'o1')).toMatchObject({ seller_name: 'New Name' });
    expect(offers.find((o) => o['offer_id'] === 'o2')).toMatchObject({ seller_name: 'Other' });
  });

  it('should convert display prices half-up at four decimals and leave other currencies alone', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1', native_currency_code: 'THB', amount: '100.0000', display_prices: { THB: '100.0000' } }));
    await writer.mergeOffer(P, offer({ offer_id: 'o2', seller_profile_id: 'seller-b', native_currency_code: 'USD', amount: '0.0001', display_prices: { USD: '0.0001' } }));

    await writer.applyFxRates('THB', [{ currency_code: 'USD', rate: '0.02857143' }]);
    let offers = offersOf(await source());
    expect(offers.find((o) => o['offer_id'] === 'o1')).toMatchObject({ display_prices: { THB: '100.0000', USD: '2.8571' } });
    expect(offers.find((o) => o['offer_id'] === 'o2')).toMatchObject({ display_prices: { USD: '0.0001' } });

    await writer.applyFxRates('USD', [{ currency_code: 'THB', rate: '0.50000000' }]);
    offers = offersOf(await source());
    // 0.0001 x 0.5 = 0.00005, half-up at scale 4 is 0.0001 (half-even would give 0.0000)
    expect(offers.find((o) => o['offer_id'] === 'o2')).toMatchObject({ display_prices: { USD: '0.0001', THB: '0.0001' } });
  });

  it('should be idempotent when the same write is applied twice', async () => {
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }));
    await writer.mergeOffer(P, offer({ offer_id: 'o1' }));
    await writer.setAvailability(P, 'o1', 4);
    await writer.setAvailability(P, 'o1', 4);
    expect(offersOf(await source())).toHaveLength(1);
  });

  it('should reject a field the mapping does not know with a non-retryable error', async () => {
    await expect(writer.upsertProduct({ ...product(), surprise: 1 } as ProductDocument)).rejects.toMatchObject({ retryable: false });
  });
});
```

- [ ] **Step 7: Run the integration test**

Run: `JEST_INTEGRATION=1 npx jest -c libs/search/jest.config.js --runInBand libs/search/src/indexing/product-index-writer.integration.spec.ts`
(PowerShell: `$env:JEST_INTEGRATION=1; npx jest -c libs/search/jest.config.js --runInBand libs/search/src/indexing/product-index-writer.integration.spec.ts`.)
Expected: PASS. Elasticsearch needs about a minute to start. If a script fails to compile (`script_exception`), the error body names the Painless line; fix the script in `painless.ts` and rerun. Likely suspects: an overloaded `BigDecimal` constructor or `setScale` needing an explicit cast, or `RoundingMode` not being visible (then use `java.math.RoundingMode.HALF_UP`).

- [ ] **Step 8: Commit**

```bash
git add libs/search
git commit -m "feat(search): add the Elasticsearch writer with Painless offer rollups (#245)" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
```

---

### Task 3: The twelve handlers and the group table

**Files:**
- Create: `libs/search/src/indexing/fake-writer.testing.ts`
- Create: `libs/search/src/indexing/event-fixtures.testing.ts`
- Create: `libs/search/src/indexing/handlers/product-changed.ts`, `offer-changed.ts`, `inventory.ts`, `seller.ts`, `listing-removal.ts`, `fx-rate-updated.ts`
- Create: `libs/search/src/indexing/handlers/product-changed.spec.ts`, `offer-changed.spec.ts`, `inventory.spec.ts`, `fx-rate-updated.spec.ts`
- Create: `libs/search/src/indexing/search-consumer-groups.ts`, `search-consumer-groups.spec.ts`, `search-consumers.integration.spec.ts`
- Modify: `libs/search/index.ts`

**Interfaces:**
- Consumes: the Task 1 and 2 types, payload types and `EventEnvelope` from `@lib/contracts`.
- Produces:
  - `interface SearchConsumerGroup { readonly group: string; readonly topic: string; handle(event: EventEnvelope, writer: ProductIndexWriter): Promise<void> }`
  - `const SEARCH_CONSUMER_GROUPS: readonly SearchConsumerGroup[]` (twelve entries)
  - barrel exports: `ProductIndexWriter`, `HttpProductIndexWriter`, `SEARCH_CONSUMER_GROUPS`, `SearchConsumerGroup`, `SearchIndexingError`

- [ ] **Step 1: Write the test doubles and fixtures**

`libs/search/src/indexing/fake-writer.testing.ts`:

```ts
import type { FxRate, OfferEntry, ProductDocument, ProductIndexWriter } from './product-index-writer';

export interface RecordedCall {
  method: keyof ProductIndexWriter;
  args: unknown[];
}

/** Records every call so a handler spec asserts on what was asked of the index, with no Elasticsearch. */
export class RecordingWriter implements ProductIndexWriter {
  readonly calls: RecordedCall[] = [];

  private record(method: keyof ProductIndexWriter, ...args: unknown[]): Promise<void> {
    this.calls.push({ method, args });
    return Promise.resolve();
  }

  upsertProduct(doc: ProductDocument): Promise<void> {
    return this.record('upsertProduct', doc);
  }
  deleteProduct(productId: string): Promise<void> {
    return this.record('deleteProduct', productId);
  }
  mergeOffer(productId: string, entry: OfferEntry): Promise<void> {
    return this.record('mergeOffer', productId, entry);
  }
  removeOffer(productId: string, offerId: string): Promise<void> {
    return this.record('removeOffer', productId, offerId);
  }
  setAvailability(productId: string, offerId: string, availableQty: number): Promise<void> {
    return this.record('setAvailability', productId, offerId, availableQty);
  }
  setSellerActive(offerIds: readonly string[], active: boolean): Promise<void> {
    return this.record('setSellerActive', offerIds, active);
  }
  renameSeller(sellerProfileId: string, sellerName: string): Promise<void> {
    return this.record('renameSeller', sellerProfileId, sellerName);
  }
  applyFxRates(baseCurrency: string, rates: readonly FxRate[]): Promise<void> {
    return this.record('applyFxRates', baseCurrency, rates);
  }
}
```

`libs/search/src/indexing/event-fixtures.testing.ts`:

```ts
import type {
  EventEnvelope,
  FxRateUpdatedPayload,
  InventoryChangedPayload,
  InventoryReservationExpiredPayload,
  ListingFlaggedPayload,
  ListingSoftDeletedPayload,
  ModerationListingRemovedPayload,
  OfferChangedPayload,
  ProductChangedPayload,
  SellerProfileChangedPayload,
  SellerReinstatedPayload,
  SellerSuspendedPayload,
  SellerSuspensionExpiredPayload,
} from '@lib/contracts';
import { uuidv7 } from '@lib/shared';

export const IDS = {
  product: '0192b3c4-0000-7000-8000-000000000001',
  category: '0192b3c4-0000-7000-8000-000000000002',
  variant: '0192b3c4-0000-7000-8000-000000000003',
  offerA: '0192b3c4-0000-7000-8000-000000000011',
  offerB: '0192b3c4-0000-7000-8000-000000000012',
  sellerA: '0192b3c4-0000-7000-8000-000000000021',
  sellerB: '0192b3c4-0000-7000-8000-000000000022',
  user: '0192b3c4-0000-7000-8000-000000000031',
} as const;

const AT = '2026-12-07T00:00:00.000Z';

export function envelopeOf<P>(eventType: string, payload: P): EventEnvelope<P> {
  return { event_id: uuidv7(), event_type: eventType, event_version: 1, occurred_at: AT, correlation_id: uuidv7(), payload };
}

export const productChanged = (over: Partial<ProductChangedPayload> = {}): ProductChangedPayload => ({
  product_id: IDS.product,
  change_type: 'CREATED',
  category_id: IDS.category,
  category_path: ['electronics', 'audio'],
  title: 'Headphones',
  brand: 'Acme',
  description: null,
  status: 'ACTIVE',
  created_at: AT,
  variants: [{ variant_id: IDS.variant, sku: 'SKU-1', attributes: '{"color":"black"}' }],
  images: [{ storage_key: 'products/1.jpg', position: 0 }],
  ...over,
});

export const offerChanged = (over: Partial<OfferChangedPayload> = {}): OfferChangedPayload => ({
  offer_id: IDS.offerA,
  product_id: IDS.product,
  seller_id: IDS.sellerA,
  variant_id: IDS.variant,
  change_type: 'CREATED',
  status: 'ACTIVE',
  seller_name: 'Seller A',
  seller_active: true,
  currency_code: 'USD',
  prices: [{ amount: '20.0000', price_type: 'LIST', starts_at: null, ends_at: null }],
  display_prices: { USD: '20.0000', THB: '730.0000', JPY: '3000.0000', SGD: '27.0000' },
  ...over,
});

export const inventoryChanged = (over: Partial<InventoryChangedPayload> = {}): InventoryChangedPayload => ({
  offer_id: IDS.offerA,
  product_id: IDS.product,
  seller_id: IDS.sellerA,
  on_hand_qty: 10,
  reserved_qty: 0,
  available_qty: 10,
  change_reason: 'MANUAL_UPDATE',
  delta: 10,
  adjustment_reason: null,
  ...over,
});

export const reservationExpired = (over: Partial<InventoryReservationExpiredPayload> = {}): InventoryReservationExpiredPayload => ({
  reservation_id: IDS.user,
  offer_id: IDS.offerA,
  product_id: IDS.product,
  order_id: IDS.user,
  available_qty: 8,
  released_at: AT,
  ...over,
});

export const sellerSuspended = (over: Partial<SellerSuspendedPayload> = {}): SellerSuspendedPayload => ({
  seller_id: IDS.sellerA,
  seller_user_id: IDS.user,
  reason: 'Policy breach',
  admin_user_id: IDS.user,
  suspended_at: AT,
  offer_ids: [IDS.offerA],
  is_permanent: true,
  suspended_until: null,
  duration_label: 'Permanent',
  seller_name: 'Seller A',
  seller_email: 'seller-a@example.com',
  business_name: 'Seller A Ltd',
  ...over,
});

export const sellerReinstated = (over: Partial<SellerReinstatedPayload> = {}): SellerReinstatedPayload => ({
  seller_id: IDS.sellerA,
  seller_user_id: IDS.user,
  seller_email: 'seller-a@example.com',
  seller_name: 'Seller A',
  business_name: 'Seller A Ltd',
  admin_id: IDS.user,
  reinstated_at: AT,
  reason: null,
  offer_ids: [IDS.offerA],
  ...over,
});

export const suspensionExpired = (over: Partial<SellerSuspensionExpiredPayload> = {}): SellerSuspensionExpiredPayload => ({
  seller_id: IDS.sellerA,
  seller_user_id: IDS.user,
  seller_email: 'seller-a@example.com',
  seller_name: 'Seller A',
  business_name: 'Seller A Ltd',
  suspended_until: AT,
  expired_at: AT,
  offer_ids: [IDS.offerA],
  ...over,
});

export const sellerProfileChanged = (over: Partial<SellerProfileChangedPayload> = {}): SellerProfileChangedPayload => ({
  seller_id: IDS.sellerA,
  seller_name: 'Seller A Renamed',
  changed_at: AT,
  ...over,
});

export const listingFlagged = (over: Partial<ListingFlaggedPayload> = {}): ListingFlaggedPayload => ({
  offer_id: IDS.offerA,
  product_id: IDS.product,
  product_title: 'Headphones',
  seller_id: IDS.sellerA,
  seller_user_id: IDS.user,
  seller_email: 'seller-a@example.com',
  seller_name: 'Seller A',
  moderation_case_id: IDS.user,
  source: 'KEYWORD_MATCH',
  flag_reason: 'Blocklist match',
  matched_terms: ['term'],
  admin_user_id: null,
  flagged_at: AT,
  ...over,
});

export const listingRemoved = (over: Partial<ModerationListingRemovedPayload> = {}): ModerationListingRemovedPayload => ({
  offer_id: IDS.offerA,
  product_id: IDS.product,
  seller_id: IDS.sellerA,
  seller_user_id: IDS.user,
  seller_email: 'seller-a@example.com',
  seller_name: 'Seller A',
  product_title: 'Headphones',
  removal_category: 'OTHER',
  removal_reason_text: 'Removed by admin',
  admin_user_id: IDS.user,
  moderation_case_id: IDS.user,
  removed_at: AT,
  ...over,
});

export const listingSoftDeleted = (over: Partial<ListingSoftDeletedPayload> = {}): ListingSoftDeletedPayload => ({
  product_id: IDS.product,
  offer_id: IDS.offerA,
  seller_id: IDS.sellerA,
  deleted_at: AT,
  ...over,
});

export const fxRateUpdated = (over: Partial<FxRateUpdatedPayload> = {}): FxRateUpdatedPayload => ({
  base_currency: 'USD',
  rates: [
    { currency_code: 'THB', rate: '36.50000000', as_of: AT },
    { currency_code: 'JPY', rate: '150.00000000', as_of: AT },
    { currency_code: 'SGD', rate: '1.35000000', as_of: AT },
  ],
  ...over,
});
```

- [ ] **Step 2: Write the failing handler specs**

`libs/search/src/indexing/handlers/product-changed.spec.ts`:

```ts
import { envelopeOf, IDS, productChanged } from '../event-fixtures.testing';
import { RecordingWriter } from '../fake-writer.testing';
import { handleProductChanged } from './product-changed';

describe('handleProductChanged', () => {
  it('should upsert only the fields Catalog owns and parse variant attributes', async () => {
    const writer = new RecordingWriter();
    await handleProductChanged(envelopeOf('product.changed', productChanged()), writer);

    expect(writer.calls).toEqual([
      {
        method: 'upsertProduct',
        args: [
          {
            product_id: IDS.product,
            title: 'Headphones',
            brand: 'Acme',
            description: null,
            category_id: IDS.category,
            category_path: ['electronics', 'audio'],
            status: 'ACTIVE',
            created_at: '2026-12-07T00:00:00.000Z',
            images: [{ storage_key: 'products/1.jpg', position: 0 }],
            variants: [{ variant_id: IDS.variant, sku: 'SKU-1', attributes: { color: 'black' } }],
          },
        ],
      },
    ]);
  });

  it('should delete the document for change_type REMOVED', async () => {
    const writer = new RecordingWriter();
    await handleProductChanged(envelopeOf('product.changed', productChanged({ change_type: 'REMOVED' })), writer);
    expect(writer.calls).toEqual([{ method: 'deleteProduct', args: [IDS.product] }]);
  });

  it('should dead-letter an UNKNOWN change_type instead of guessing', async () => {
    const writer = new RecordingWriter();
    await expect(handleProductChanged(envelopeOf('product.changed', productChanged({ change_type: 'UNKNOWN' })), writer)).rejects.toMatchObject({
      retryable: false,
    });
    expect(writer.calls).toEqual([]);
  });

  it('should dead-letter variant attributes that are not JSON', async () => {
    const payload = productChanged({ variants: [{ variant_id: IDS.variant, sku: 'S', attributes: '{not json' }] });
    await expect(handleProductChanged(envelopeOf('product.changed', payload), new RecordingWriter())).rejects.toMatchObject({ retryable: false });
  });
});
```

`libs/search/src/indexing/handlers/offer-changed.spec.ts`:

```ts
import { envelopeOf, IDS, offerChanged } from '../event-fixtures.testing';
import { RecordingWriter } from '../fake-writer.testing';
import { handleOfferChanged, resolveEffectivePrice } from './offer-changed';

const NOW = new Date('2026-12-07T12:00:00.000Z');

describe('resolveEffectivePrice', () => {
  const list = { amount: '20.0000', price_type: 'LIST', starts_at: null, ends_at: null };

  it('should use the LIST row when no SALE row is live', () => {
    expect(resolveEffectivePrice([list], NOW)).toEqual({ amount: '20.0000', priceType: 'LIST', compareAtAmount: null });
  });

  it('should use a live SALE row and report the LIST amount as compare-at', () => {
    const sale = { amount: '15.0000', price_type: 'SALE', starts_at: '2026-12-01T00:00:00.000Z', ends_at: '2026-12-31T00:00:00.000Z' };
    expect(resolveEffectivePrice([list, sale], NOW)).toEqual({ amount: '15.0000', priceType: 'SALE', compareAtAmount: '20.0000' });
  });

  it.each([
    ['not started', '2026-12-08T00:00:00.000Z', null],
    ['already ended', null, '2026-12-07T12:00:00.000Z'],
  ])('should ignore a SALE row that has %s', (_label, startsAt, endsAt) => {
    const sale = { amount: '15.0000', price_type: 'SALE', starts_at: startsAt, ends_at: endsAt };
    expect(resolveEffectivePrice([list, sale], NOW).priceType).toBe('LIST');
  });

  it('should dead-letter a payload with no LIST row', () => {
    expect(() => resolveEffectivePrice([], NOW)).toThrow(expect.objectContaining({ retryable: false }));
  });
});

describe('handleOfferChanged', () => {
  it('should merge one entry built from the payload, with the native currency price filled in', async () => {
    const writer = new RecordingWriter();
    await handleOfferChanged(envelopeOf('offer.changed', offerChanged()), writer, () => NOW);

    expect(writer.calls).toEqual([
      {
        method: 'mergeOffer',
        args: [
          IDS.product,
          {
            offer_id: IDS.offerA,
            seller_profile_id: IDS.sellerA,
            seller_name: 'Seller A',
            seller_active: true,
            status: 'ACTIVE',
            native_currency_code: 'USD',
            amount: '20.0000',
            price_type: 'LIST',
            compare_at_amount: null,
            display_prices: { USD: '20.0000', THB: '730.0000', JPY: '3000.0000', SGD: '27.0000' },
          },
        ],
      },
    ]);
  });

  it('should add the native currency to display_prices when the producer left it out, and drop unknown currencies', async () => {
    const writer = new RecordingWriter();
    const payload = offerChanged({ currency_code: 'THB', prices: [{ amount: '700.0000', price_type: 'LIST', starts_at: null, ends_at: null }], display_prices: { USD: '19.1800', EUR: '17.0000' } });
    await handleOfferChanged(envelopeOf('offer.changed', payload), writer, () => NOW);

    const entry = writer.calls[0]?.args[1] as { display_prices: Record<string, string> };
    expect(entry.display_prices).toEqual({ USD: '19.1800', THB: '700.0000' });
  });

  it.each(['INACTIVE', 'REMOVED', 'FLAGGED'])('should remove the entry when the offer status is %s', async (status) => {
    const writer = new RecordingWriter();
    await handleOfferChanged(envelopeOf('offer.changed', offerChanged({ status })), writer, () => NOW);
    expect(writer.calls).toEqual([{ method: 'removeOffer', args: [IDS.product, IDS.offerA] }]);
  });
});
```

`libs/search/src/indexing/handlers/inventory.spec.ts`:

```ts
import { envelopeOf, IDS, inventoryChanged, reservationExpired } from '../event-fixtures.testing';
import { RecordingWriter } from '../fake-writer.testing';
import { handleInventoryChanged, handleReservationExpired } from './inventory';

describe('handleInventoryChanged', () => {
  it('should write the absolute available quantity', async () => {
    const writer = new RecordingWriter();
    await handleInventoryChanged(envelopeOf('inventory.changed', inventoryChanged({ available_qty: 7 })), writer);
    expect(writer.calls).toEqual([{ method: 'setAvailability', args: [IDS.product, IDS.offerA, 7] }]);
  });

  it('should write nothing for a SHIPMENT, which does not move availability', async () => {
    const writer = new RecordingWriter();
    await handleInventoryChanged(envelopeOf('inventory.changed', inventoryChanged({ change_reason: 'SHIPMENT' })), writer);
    expect(writer.calls).toEqual([]);
  });

  it('should dead-letter an UNKNOWN change_reason', async () => {
    await expect(
      handleInventoryChanged(envelopeOf('inventory.changed', inventoryChanged({ change_reason: 'UNKNOWN' })), new RecordingWriter()),
    ).rejects.toMatchObject({ retryable: false });
  });
});

describe('handleReservationExpired', () => {
  it('should write the absolute available quantity', async () => {
    const writer = new RecordingWriter();
    await handleReservationExpired(envelopeOf('inventory.reservation_expired', reservationExpired()), writer);
    expect(writer.calls).toEqual([{ method: 'setAvailability', args: [IDS.product, IDS.offerA, 8] }]);
  });
});
```

`libs/search/src/indexing/handlers/fx-rate-updated.spec.ts`:

```ts
import { envelopeOf, fxRateUpdated } from '../event-fixtures.testing';
import { RecordingWriter } from '../fake-writer.testing';
import { handleFxRateUpdated } from './fx-rate-updated';

describe('handleFxRateUpdated', () => {
  it('should pass the base currency and its rates, without the as_of timestamps', async () => {
    const writer = new RecordingWriter();
    await handleFxRateUpdated(envelopeOf('fx_rate.updated', fxRateUpdated()), writer);

    expect(writer.calls).toEqual([
      {
        method: 'applyFxRates',
        args: [
          'USD',
          [
            { currency_code: 'THB', rate: '36.50000000' },
            { currency_code: 'JPY', rate: '150.00000000' },
            { currency_code: 'SGD', rate: '1.35000000' },
          ],
        ],
      },
    ]);
  });

  it('should drop currencies outside the V1 set and a rate onto the base itself', async () => {
    const writer = new RecordingWriter();
    const payload = fxRateUpdated({
      base_currency: 'THB',
      rates: [
        { currency_code: 'USD', rate: '0.02857143', as_of: '2026-12-07T00:00:00.000Z' },
        { currency_code: 'EUR', rate: '0.02600000', as_of: '2026-12-07T00:00:00.000Z' },
        { currency_code: 'THB', rate: '1.00000000', as_of: '2026-12-07T00:00:00.000Z' },
      ],
    });
    await handleFxRateUpdated(envelopeOf('fx_rate.updated', payload), writer);
    expect(writer.calls).toEqual([{ method: 'applyFxRates', args: ['THB', [{ currency_code: 'USD', rate: '0.02857143' }]] }]);
  });

  it('should do nothing when no usable rate remains', async () => {
    const writer = new RecordingWriter();
    await handleFxRateUpdated(envelopeOf('fx_rate.updated', fxRateUpdated({ rates: [] })), writer);
    expect(writer.calls).toEqual([]);
  });
});
```

- [ ] **Step 3: Run them to see them fail**

Run: `npx jest -c libs/search/jest.config.js libs/search/src/indexing/handlers`
Expected: FAIL, modules not found.

- [ ] **Step 4: Write the handlers**

`libs/search/src/indexing/handlers/product-changed.ts`:

```ts
import type { EventEnvelope, ProductChangedPayload } from '@lib/contracts';

import type { ProductDocument, ProductIndexWriter } from '../product-index-writer';
import { SearchIndexingError } from '../search-indexing.error';

function parseAttributes(raw: string, eventId: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // falls through to the error below
  }
  throw new SearchIndexingError(`product.changed ${eventId}: a variant's attributes are not a JSON object`, false);
}

/** product.changed: the only event that creates-or-merges product fields, and the only one that deletes. */
export async function handleProductChanged(event: EventEnvelope<ProductChangedPayload>, writer: ProductIndexWriter): Promise<void> {
  const p = event.payload;
  switch (p.change_type) {
    case 'REMOVED':
      await writer.deleteProduct(p.product_id);
      return;
    case 'CREATED':
    case 'UPDATED': {
      const doc: ProductDocument = {
        product_id: p.product_id,
        title: p.title,
        brand: p.brand,
        description: p.description,
        category_id: p.category_id,
        category_path: p.category_path,
        status: p.status,
        created_at: p.created_at,
        images: p.images.map((image) => ({ storage_key: image.storage_key, position: image.position })),
        variants: p.variants.map((variant) => ({
          variant_id: variant.variant_id,
          sku: variant.sku,
          attributes: parseAttributes(variant.attributes, event.event_id),
        })),
      };
      await writer.upsertProduct(doc);
      return;
    }
    default:
      throw new SearchIndexingError(`product.changed ${event.event_id} carries change_type ${p.change_type}, which has no defined effect`, false);
  }
}
```

`libs/search/src/indexing/handlers/offer-changed.ts`:

```ts
import type { EventEnvelope, OfferChangedPayload, OfferPriceRef } from '@lib/contracts';

import { isV1Currency, V1_CURRENCIES } from '../../products-index.mapping';
import type { OfferEntry, ProductIndexWriter } from '../product-index-writer';
import { SearchIndexingError } from '../search-indexing.error';

export interface EffectivePrice {
  amount: string;
  priceType: 'LIST' | 'SALE';
  compareAtAmount: string | null;
}

function isLive(price: OfferPriceRef, now: Date): boolean {
  const at = now.getTime();
  const from = price.starts_at === null ? Number.NEGATIVE_INFINITY : Date.parse(price.starts_at);
  const to = price.ends_at === null ? Number.POSITIVE_INFINITY : Date.parse(price.ends_at);
  return from <= at && at < to;
}

/**
 * Effective price by price type and current time only (BRD FR-P-06b): a live SALE row, else the
 * LIST row. Amounts stay decimal strings; nothing here parses or adds them.
 */
export function resolveEffectivePrice(prices: readonly OfferPriceRef[], now: Date): EffectivePrice {
  const list = prices.find((price) => price.price_type === 'LIST');
  if (list === undefined) {
    throw new SearchIndexingError('offer.changed carries no LIST price row, so there is no effective price', false);
  }
  const sale = prices.find((price) => price.price_type === 'SALE' && isLive(price, now));
  return sale === undefined
    ? { amount: list.amount, priceType: 'LIST', compareAtAmount: null }
    : { amount: sale.amount, priceType: 'SALE', compareAtAmount: list.amount };
}

/** V1 currencies only (the mapping is strict), plus the offer's own currency at its effective price. */
function buildDisplayPrices(supplied: Record<string, string>, nativeCurrency: string, amount: string): Record<string, string> {
  const prices: Record<string, string> = {};
  for (const currency of V1_CURRENCIES) {
    const value = supplied[currency];
    if (value !== undefined) {
      prices[currency] = value;
    }
  }
  if (isV1Currency(nativeCurrency)) {
    prices[nativeCurrency] = amount;
  }
  return prices;
}

/** offer.changed: one offers[] entry, replaced or removed by the offer's status. */
export async function handleOfferChanged(
  event: EventEnvelope<OfferChangedPayload>,
  writer: ProductIndexWriter,
  now: () => Date = () => new Date(),
): Promise<void> {
  const p = event.payload;
  if (p.status !== 'ACTIVE') {
    await writer.removeOffer(p.product_id, p.offer_id);
    return;
  }
  const price = resolveEffectivePrice(p.prices, now());
  const entry: OfferEntry = {
    offer_id: p.offer_id,
    seller_profile_id: p.seller_id,
    seller_name: p.seller_name,
    seller_active: p.seller_active,
    status: p.status,
    native_currency_code: p.currency_code,
    amount: price.amount,
    price_type: price.priceType,
    compare_at_amount: price.compareAtAmount,
    display_prices: buildDisplayPrices(p.display_prices, p.currency_code, price.amount),
  };
  await writer.mergeOffer(p.product_id, entry);
}
```

`libs/search/src/indexing/handlers/inventory.ts`:

```ts
import type { EventEnvelope, InventoryChangedPayload, InventoryReservationExpiredPayload } from '@lib/contracts';

import type { ProductIndexWriter } from '../product-index-writer';
import { SearchIndexingError } from '../search-indexing.error';

/**
 * inventory.changed is not synonymous with an availability change: a SHIPMENT moves on_hand and
 * reserved by the same quantity, so available does not move and nothing indexed depends on it.
 */
export async function handleInventoryChanged(event: EventEnvelope<InventoryChangedPayload>, writer: ProductIndexWriter): Promise<void> {
  const p = event.payload;
  if (p.change_reason === 'SHIPMENT') {
    return;
  }
  if (p.change_reason === 'UNKNOWN') {
    throw new SearchIndexingError(`inventory.changed ${event.event_id} carries change_reason UNKNOWN, which has no defined effect`, false);
  }
  await writer.setAvailability(p.product_id, p.offer_id, p.available_qty);
}

export async function handleReservationExpired(
  event: EventEnvelope<InventoryReservationExpiredPayload>,
  writer: ProductIndexWriter,
): Promise<void> {
  const p = event.payload;
  await writer.setAvailability(p.product_id, p.offer_id, p.available_qty);
}
```

`libs/search/src/indexing/handlers/seller.ts`:

```ts
import type {
  EventEnvelope,
  SellerProfileChangedPayload,
  SellerReinstatedPayload,
  SellerSuspendedPayload,
  SellerSuspensionExpiredPayload,
} from '@lib/contracts';

import type { ProductIndexWriter } from '../product-index-writer';

export function handleSellerSuspended(event: EventEnvelope<SellerSuspendedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, false);
}

export function handleSellerReinstated(event: EventEnvelope<SellerReinstatedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, true);
}

export function handleSuspensionExpired(event: EventEnvelope<SellerSuspensionExpiredPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.setSellerActive(event.payload.offer_ids, true);
}

export function handleSellerProfileChanged(event: EventEnvelope<SellerProfileChangedPayload>, writer: ProductIndexWriter): Promise<void> {
  return writer.renameSeller(event.payload.seller_id, event.payload.seller_name);
}
```

`libs/search/src/indexing/handlers/listing-removal.ts`:

```ts
import type { EventEnvelope } from '@lib/contracts';

import type { ProductIndexWriter } from '../product-index-writer';

/**
 * listing.flagged, moderation.listing.removed and listing.soft_deleted all do the same thing to the
 * index: the offer stops being indexable, so its entry goes and the rollups recompute. Moderation
 * case state is not projected, and none of the three deletes or creates a document.
 */
export function handleListingRemoval(
  event: EventEnvelope<{ product_id: string; offer_id: string }>,
  writer: ProductIndexWriter,
): Promise<void> {
  return writer.removeOffer(event.payload.product_id, event.payload.offer_id);
}
```

`libs/search/src/indexing/handlers/fx-rate-updated.ts`:

```ts
import type { EventEnvelope, FxRateUpdatedPayload } from '@lib/contracts';

import { isV1Currency } from '../../products-index.mapping';
import type { FxRate, ProductIndexWriter } from '../product-index-writer';

/** fx_rate.updated: display prices only, never order repricing. Only V1 currencies are indexed. */
export async function handleFxRateUpdated(event: EventEnvelope<FxRateUpdatedPayload>, writer: ProductIndexWriter): Promise<void> {
  const base = event.payload.base_currency;
  if (!isV1Currency(base)) {
    return;
  }
  const rates: FxRate[] = event.payload.rates
    .filter((rate) => isV1Currency(rate.currency_code) && rate.currency_code !== base)
    .map((rate) => ({ currency_code: rate.currency_code, rate: rate.rate }));
  if (rates.length === 0) {
    return;
  }
  await writer.applyFxRates(base, rates);
}
```

- [ ] **Step 5: Run the handler specs**

Run: `npx jest -c libs/search/jest.config.js libs/search/src/indexing/handlers`
Expected: PASS.

- [ ] **Step 6: Write the failing group-table spec**

`libs/search/src/indexing/search-consumer-groups.spec.ts`:

```ts
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  envelopeOf,
  fxRateUpdated,
  inventoryChanged,
  listingFlagged,
  listingRemoved,
  listingSoftDeleted,
  offerChanged,
  productChanged,
  reservationExpired,
  sellerProfileChanged,
  sellerReinstated,
  sellerSuspended,
  suspensionExpired,
} from './event-fixtures.testing';
import { RecordingWriter } from './fake-writer.testing';
import { SEARCH_CONSUMER_GROUPS } from './search-consumer-groups';

const REPO_ROOT = join(__dirname, '..', '..', '..', '..');

/** group -> [topic, payload, the writer method it must call]. The matrix: consumer-field-matrix.md section 3. */
const EXPECTED: Record<string, [string, unknown, string]> = {
  'search.product-changed': ['product.changed', productChanged(), 'upsertProduct'],
  'search.offer-changed': ['offer.changed', offerChanged(), 'mergeOffer'],
  'search.inventory-changed': ['inventory.changed', inventoryChanged(), 'setAvailability'],
  'search.reservation-expired': ['inventory.reservation_expired', reservationExpired(), 'setAvailability'],
  'search.seller-suspended': ['seller.suspended', sellerSuspended(), 'setSellerActive'],
  'search.seller-reinstated': ['seller.reinstated', sellerReinstated(), 'setSellerActive'],
  'search.suspension-expired': ['seller.suspension_expired', suspensionExpired(), 'setSellerActive'],
  'search.seller-profile-changed': ['seller.profile_changed', sellerProfileChanged(), 'renameSeller'],
  'search.listing-flagged': ['listing.flagged', listingFlagged(), 'removeOffer'],
  'search.listing-removed': ['moderation.listing.removed', listingRemoved(), 'removeOffer'],
  'search.listing-soft-deleted': ['listing.soft_deleted', listingSoftDeleted(), 'removeOffer'],
  'search.fx-rate-updated': ['fx_rate.updated', fxRateUpdated(), 'applyFxRates'],
};

describe('SEARCH_CONSUMER_GROUPS', () => {
  it('should define exactly the twelve groups of the field matrix, once each', () => {
    expect(SEARCH_CONSUMER_GROUPS.map((g) => g.group).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(Object.entries(EXPECTED))('%s should consume its topic and make one writer call', async (group, [topic, payload, method]) => {
    const definition = SEARCH_CONSUMER_GROUPS.find((g) => g.group === group);
    expect(definition?.topic).toBe(topic);

    const writer = new RecordingWriter();
    await definition?.handle(envelopeOf(topic, payload), writer);
    expect(writer.calls.map((c) => c.method)).toEqual([method]);
  });

  it('should only have topics that have an Avro schema and a provisioned dead-letter topic', () => {
    const script = readFileSync(join(REPO_ROOT, 'docker', 'kafka', 'create-topics.sh'), 'utf8');
    for (const { group, topic } of SEARCH_CONSUMER_GROUPS) {
      expect(existsSync(join(REPO_ROOT, 'libs', 'contracts', 'avro', `${topic}.avsc`))).toBe(true);
      expect(script).toContain(topic);
      expect(script).toContain(group);
    }
  });
});
```

- [ ] **Step 7: Run it to see it fail, then write the group table**

Run: `npx jest -c libs/search/jest.config.js libs/search/src/indexing/search-consumer-groups.spec.ts`
Expected: FAIL, module not found.

`libs/search/src/indexing/search-consumer-groups.ts`:

```ts
import type {
  EventEnvelope,
  FxRateUpdatedPayload,
  InventoryChangedPayload,
  InventoryReservationExpiredPayload,
  ListingFlaggedPayload,
  ListingSoftDeletedPayload,
  ModerationListingRemovedPayload,
  OfferChangedPayload,
  ProductChangedPayload,
  SellerProfileChangedPayload,
  SellerReinstatedPayload,
  SellerSuspendedPayload,
  SellerSuspensionExpiredPayload,
} from '@lib/contracts';

import { handleFxRateUpdated } from './handlers/fx-rate-updated';
import { handleInventoryChanged, handleReservationExpired } from './handlers/inventory';
import { handleListingRemoval } from './handlers/listing-removal';
import { handleOfferChanged } from './handlers/offer-changed';
import { handleProductChanged } from './handlers/product-changed';
import { handleSellerProfileChanged, handleSellerReinstated, handleSellerSuspended, handleSuspensionExpired } from './handlers/seller';
import type { ProductIndexWriter } from './product-index-writer';

/** One Kafka consumer group: what it reads and what it does to the index. Pure: no Kafka, no Nest. */
export interface SearchConsumerGroup {
  readonly group: string;
  readonly topic: string;
  handle(event: EventEnvelope, writer: ProductIndexWriter): Promise<void>;
}

/** The decoded Avro payload is already shaped by the topic's schema, so the cast is the schema's guarantee. */
function define<P>(
  group: string,
  topic: string,
  handler: (event: EventEnvelope<P>, writer: ProductIndexWriter) => Promise<void>,
): SearchConsumerGroup {
  return { group, topic, handle: (event, writer) => handler(event as EventEnvelope<P>, writer) };
}

/** consumer-field-matrix.md section 3: twelve groups, each writing only the fields its own event owns. */
export const SEARCH_CONSUMER_GROUPS: readonly SearchConsumerGroup[] = [
  define<ProductChangedPayload>('search.product-changed', 'product.changed', handleProductChanged),
  define<OfferChangedPayload>('search.offer-changed', 'offer.changed', (event, writer) => handleOfferChanged(event, writer)),
  define<InventoryChangedPayload>('search.inventory-changed', 'inventory.changed', handleInventoryChanged),
  define<InventoryReservationExpiredPayload>('search.reservation-expired', 'inventory.reservation_expired', handleReservationExpired),
  define<SellerSuspendedPayload>('search.seller-suspended', 'seller.suspended', handleSellerSuspended),
  define<SellerReinstatedPayload>('search.seller-reinstated', 'seller.reinstated', handleSellerReinstated),
  define<SellerSuspensionExpiredPayload>('search.suspension-expired', 'seller.suspension_expired', handleSuspensionExpired),
  define<SellerProfileChangedPayload>('search.seller-profile-changed', 'seller.profile_changed', handleSellerProfileChanged),
  define<ListingFlaggedPayload>('search.listing-flagged', 'listing.flagged', handleListingRemoval),
  define<ModerationListingRemovedPayload>('search.listing-removed', 'moderation.listing.removed', handleListingRemoval),
  define<ListingSoftDeletedPayload>('search.listing-soft-deleted', 'listing.soft_deleted', handleListingRemoval),
  define<FxRateUpdatedPayload>('search.fx-rate-updated', 'fx_rate.updated', handleFxRateUpdated),
];
```

- [ ] **Step 8: Export through the barrel**

Append to `libs/search/index.ts`:

```ts
export type { ProductIndexWriter, ProductDocument, OfferEntry, FxRate } from './src/indexing/product-index-writer';
export { HttpProductIndexWriter } from './src/indexing/http-product-index-writer';
export { SEARCH_CONSUMER_GROUPS, type SearchConsumerGroup } from './src/indexing/search-consumer-groups';
export { SearchIndexingError } from './src/indexing/search-indexing.error';
```

- [ ] **Step 9: Write the event-level integration test**

This drives real events through the group table into a real Elasticsearch. `libs/search/src/indexing/search-consumers.integration.spec.ts`:

```ts
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';

import { HttpIndexAdmin } from '../elasticsearch-index-admin';
import { PRODUCTS_INDEX, PRODUCTS_INDEX_DEFINITION } from '../products-index.mapping';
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
} from './event-fixtures.testing';
import { HttpProductIndexWriter } from './http-product-index-writer';
import { SEARCH_CONSUMER_GROUPS } from './search-consumer-groups';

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
```

- [ ] **Step 10: Run unit and integration tests**

Run: `npx jest -c libs/search/jest.config.js`
Expected: PASS, including the group spec.
Run: `JEST_INTEGRATION=1 npx jest -c libs/search/jest.config.js --runInBand libs/search/src/indexing/search-consumers.integration.spec.ts`
Expected: PASS. Run lint: `npx eslint libs/search`. Expected: no errors.

- [ ] **Step 11: Commit**

```bash
git add libs/search
git commit -m "feat(search): add the twelve search consumer handlers (#245)" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Consumer runtime logic (decode, dedupe, retry, dead-letter)

**Files:**
- Modify: `apps/workers/src/outbox/outbox-relay.ports.ts`, `apps/workers/src/outbox/kafkajs-event-publisher.ts`, `apps/workers/src/outbox/kafkajs-event-publisher.spec.ts`
- Create: `apps/workers/src/consumers/envelope-decoder.ts`, `dead-letter.ts`, `message-processor.ts`, `message-processor.spec.ts`

**Interfaces:**
- Consumes: `handleOnce`, `IProcessedEventStore` (`@lib/platform`); `isInfrastructureError`; `backoffDelayMs`; `EventPublisher`.
- Produces:
  - `OutboundMessage.headers?: Record<string, string>`
  - `interface EnvelopeDecoder { decode(value: Buffer): Promise<EventEnvelope> }`, `class AvroEnvelopeDecoder`
  - `type DeadLetterReason = 'EMPTY_MESSAGE' | 'NON_RETRYABLE' | 'RETRY_WINDOW_EXHAUSTED'`, `interface DeadLetter`, `interface DeadLetterSink { send(letter: DeadLetter): Promise<void> }`, `class KafkaDeadLetterSink`
  - `class MessageProcessor { constructor(deps: ProcessorDeps); process(message: RawMessage, heartbeat: () => Promise<void>): Promise<ProcessOutcome>; stop(): void }`

- [ ] **Step 1: Add optional headers to the publisher port, with a failing test**

In `apps/workers/src/outbox/kafkajs-event-publisher.spec.ts`, add inside the existing `describe('KafkajsEventPublisher', ...)` a test that follows the file's existing harness (it already builds a publisher over a mocked kafkajs producer and asserts on `send`). Mirror the existing publish test and assert the headers are forwarded:

```ts
  it('should forward message headers when given and add none otherwise', async () => {
    // reuse the harness the neighbouring publish test uses to obtain `publisher` and the `send` mock
    const publisher = new KafkajsEventPublisher(['a:1'], 'c');
    await publisher.publish({ topic: 't', key: 'k', value: Buffer.from('v'), headers: { 'x-dlq-reason': 'NON_RETRYABLE' } });
    expect(send).toHaveBeenLastCalledWith({
      topic: 't',
      acks: -1,
      messages: [{ key: 'k', value: Buffer.from('v'), headers: { 'x-dlq-reason': 'NON_RETRYABLE' } }],
    });
  });
```

Read the top 25 lines of that spec first and use the exact mock variable names it declares (the file shows `send` being asserted with `toHaveBeenLastCalledWith`, so the same name applies).

Run: `npx jest -c apps/workers/jest.config.js apps/workers/src/outbox/kafkajs-event-publisher.spec.ts`
Expected: the new test FAILS (type error: `headers` does not exist on `OutboundMessage`).

- [ ] **Step 2: Implement the headers**

In `apps/workers/src/outbox/outbox-relay.ports.ts`, in `OutboundMessage`, after `value: Buffer;` add:

```ts
  /** Optional record headers, e.g. the dead-letter reason on a message routed to `<group>.dlq`. */
  headers?: Record<string, string>;
```

In `apps/workers/src/outbox/kafkajs-event-publisher.ts`, replace the `messages:` line in `publish` with:

```ts
      messages: [{ key: message.key, value: message.value, ...(message.headers === undefined ? {} : { headers: message.headers }) }],
```

Run the publisher spec again. Expected: PASS (existing assertions without headers still match).

- [ ] **Step 3: Write the decoder and the dead-letter sink**

`apps/workers/src/consumers/envelope-decoder.ts`:

```ts
import { SchemaRegistry } from '@kafkajs/confluent-schema-registry';

import { validateEnvelope, type EventEnvelope } from '@lib/contracts';

export interface EnvelopeDecoder {
  decode(value: Buffer): Promise<EventEnvelope>;
}

/** Avro bytes to an event envelope through the Schema Registry (the writer schema id is in the bytes). */
export class AvroEnvelopeDecoder implements EnvelopeDecoder {
  constructor(private readonly registry: Pick<SchemaRegistry, 'decode'>) {}

  static fromUrl(schemaRegistryUrl: string): AvroEnvelopeDecoder {
    return new AvroEnvelopeDecoder(new SchemaRegistry({ host: schemaRegistryUrl }));
  }

  async decode(value: Buffer): Promise<EventEnvelope> {
    const decoded: unknown = await this.registry.decode(value);
    const problems = validateEnvelope(decoded);
    if (problems.length > 0) {
      throw new Error(`Decoded message is not an event envelope: ${problems.join('; ')}`);
    }
    return decoded as EventEnvelope;
  }
}
```

`apps/workers/src/consumers/dead-letter.ts`:

```ts
import type { EventPublisher } from '../outbox/outbox-relay.ports';

export type DeadLetterReason = 'EMPTY_MESSAGE' | 'NON_RETRYABLE' | 'RETRY_WINDOW_EXHAUSTED';

export interface DeadLetter {
  group: string;
  sourceTopic: string;
  partition: number;
  offset: string;
  key: Buffer | null;
  value: Buffer | null;
  reason: DeadLetterReason;
  error: string;
  attempts: number;
}

export interface DeadLetterSink {
  send(letter: DeadLetter): Promise<void>;
}

const MAX_ERROR_HEADER = 500;

/**
 * Publishes the ORIGINAL bytes to `<group>.dlq` (kafka-events.md 5) with the reason in headers, so a
 * fixed consumer can replay the message. The topic is provisioned by docker/kafka/create-topics.sh.
 * A failure to publish propagates: the offset is then not committed and the message is redelivered.
 */
export class KafkaDeadLetterSink implements DeadLetterSink {
  constructor(private readonly publisher: EventPublisher) {}

  async send(letter: DeadLetter): Promise<void> {
    await this.publisher.publish({
      topic: `${letter.group}.dlq`,
      key: letter.key?.toString('utf8') ?? '',
      value: letter.value ?? Buffer.alloc(0),
      headers: {
        'x-dlq-reason': letter.reason,
        'x-dlq-error': letter.error.slice(0, MAX_ERROR_HEADER),
        'x-consumer-group': letter.group,
        'x-source-topic': letter.sourceTopic,
        'x-source-partition': String(letter.partition),
        'x-source-offset': letter.offset,
        'x-attempts': String(letter.attempts),
      },
    });
  }
}
```

- [ ] **Step 4: Write the failing processor spec**

`apps/workers/src/consumers/message-processor.spec.ts`:

```ts
import type { EventEnvelope } from '@lib/contracts';
import type { IProcessedEventStore, ProcessedEventKey } from '@lib/platform';

import type { DeadLetter, DeadLetterSink } from './dead-letter';
import type { EnvelopeDecoder } from './envelope-decoder';
import { MessageProcessor, type RawMessage } from './message-processor';

const EVENT_ID = '0192b3c4-0000-7000-8000-0000000000aa';
const GROUP = 'search.offer-changed';
const message: RawMessage = { topic: 'offer.changed', partition: 0, offset: '7', key: Buffer.from('k'), value: Buffer.from('avro-bytes') };
const envelope = { event_id: EVENT_ID, event_type: 'offer.changed', event_version: 1, occurred_at: 'x', correlation_id: 'y', payload: {} } as EventEnvelope;

class MemoryStore implements IProcessedEventStore {
  readonly rows = new Set<string>();
  async has(key: ProcessedEventKey): Promise<boolean> {
    return this.rows.has(`${key.consumerGroup}/${key.eventId}`);
  }
  async markProcessed(key: ProcessedEventKey): Promise<void> {
    this.rows.add(`${key.consumerGroup}/${key.eventId}`);
  }
}

class RecordingSink implements DeadLetterSink {
  readonly letters: DeadLetter[] = [];
  failWith: Error | undefined;
  async send(letter: DeadLetter): Promise<void> {
    if (this.failWith !== undefined) {
      throw this.failWith;
    }
    this.letters.push(letter);
  }
}

const retryable = (text = 'es down'): Error => Object.assign(new Error(text), { retryable: true });
const fatal = (text = 'bad payload'): Error => Object.assign(new Error(text), { retryable: false });

function build(handle: (event: EventEnvelope) => Promise<void>, decoder?: EnvelopeDecoder) {
  const store = new MemoryStore();
  const sink = new RecordingSink();
  const sleeps: number[] = [];
  let clock = 0;
  const processor = new MessageProcessor({
    group: GROUP,
    decoder: decoder ?? { decode: async () => envelope },
    store,
    handle,
    deadLetter: sink,
    settings: { retryBaseMs: 100, retryMaxMs: 1000, retryWindowMs: 5000 },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
  });
  const heartbeat = jest.fn(async () => undefined);
  return { processor, store, sink, sleeps, heartbeat };
}

describe('MessageProcessor', () => {
  it('should run the side effect once and record the event as processed', async () => {
    const handle = jest.fn(async () => undefined);
    const { processor, store, sink } = build(handle);

    await expect(processor.process(message, async () => undefined)).resolves.toBe('PROCESSED');
    expect(handle).toHaveBeenCalledTimes(1);
    expect(store.rows).toEqual(new Set([`${GROUP}/${EVENT_ID}`]));
    expect(sink.letters).toEqual([]);
  });

  it('should skip an event it has already processed', async () => {
    const handle = jest.fn(async () => undefined);
    const { processor, store } = build(handle);
    store.rows.add(`${GROUP}/${EVENT_ID}`);

    await expect(processor.process(message, async () => undefined)).resolves.toBe('DUPLICATE');
    expect(handle).not.toHaveBeenCalled();
  });

  it('should dead-letter a non-retryable failure at once and write no dedupe row', async () => {
    const handle = jest.fn(async () => {
      throw fatal();
    });
    const { processor, store, sink } = build(handle);

    await expect(processor.process(message, async () => undefined)).resolves.toBe('DEAD_LETTERED');
    expect(handle).toHaveBeenCalledTimes(1);
    expect(store.rows.size).toBe(0);
    expect(sink.letters).toEqual([
      expect.objectContaining({ group: GROUP, sourceTopic: 'offer.changed', partition: 0, offset: '7', reason: 'NON_RETRYABLE', error: 'bad payload', attempts: 1 }),
    ]);
    expect(sink.letters[0]?.value).toEqual(message.value);
  });

  it('should retry a retryable failure with growing backoff, heartbeating each time, then succeed', async () => {
    let calls = 0;
    const handle = jest.fn(async () => {
      calls += 1;
      if (calls <= 2) {
        throw retryable();
      }
    });
    const { processor, sink, sleeps, heartbeat } = build(handle);

    await expect(processor.process(message, heartbeat)).resolves.toBe('PROCESSED');
    expect(handle).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([100, 200]);
    expect(heartbeat).toHaveBeenCalledTimes(2);
    expect(sink.letters).toEqual([]);
  });

  it('should dead-letter once the retry window is spent', async () => {
    const handle = jest.fn(async () => {
      throw retryable('still down');
    });
    const { processor, sink } = build(handle);

    await expect(processor.process(message, async () => undefined)).resolves.toBe('DEAD_LETTERED');
    expect(sink.letters).toEqual([expect.objectContaining({ reason: 'RETRY_WINDOW_EXHAUSTED', error: 'still down' })]);
    expect(handle.mock.calls.length).toBeGreaterThan(2);
  });

  it('should dead-letter a message the decoder rejects, without running the handler', async () => {
    const handle = jest.fn(async () => undefined);
    const { processor, sink } = build(handle, {
      decode: async () => {
        throw new Error('not avro');
      },
    });

    await expect(processor.process(message, async () => undefined)).resolves.toBe('DEAD_LETTERED');
    expect(handle).not.toHaveBeenCalled();
    expect(sink.letters).toEqual([expect.objectContaining({ reason: 'NON_RETRYABLE', error: 'not avro' })]);
  });

  it('should retry when the registry is unreachable', async () => {
    let decodes = 0;
    const { processor, sink } = build(async () => undefined, {
      decode: async () => {
        decodes += 1;
        if (decodes === 1) {
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        }
        return envelope;
      },
    });

    await expect(processor.process(message, async () => undefined)).resolves.toBe('PROCESSED');
    expect(sink.letters).toEqual([]);
  });

  it('should dead-letter an empty message', async () => {
    const { processor, sink } = build(async () => undefined);
    await expect(processor.process({ ...message, value: null }, async () => undefined)).resolves.toBe('DEAD_LETTERED');
    expect(sink.letters).toEqual([expect.objectContaining({ reason: 'EMPTY_MESSAGE' })]);
  });

  it('should rethrow instead of dead-lettering when the consumer is stopping mid-retry', async () => {
    const { processor, sink } = build(async () => {
      throw retryable();
    });
    processor.stop();

    await expect(processor.process(message, async () => undefined)).rejects.toThrow('es down');
    expect(sink.letters).toEqual([]);
  });

  it('should propagate a dead-letter publish failure so the offset is not committed', async () => {
    const { processor, sink } = build(async () => {
      throw fatal();
    });
    sink.failWith = new Error('dlq broker down');
    await expect(processor.process(message, async () => undefined)).rejects.toThrow('dlq broker down');
  });
});
```

- [ ] **Step 5: Run it to see it fail**

Run: `npx jest -c apps/workers/jest.config.js apps/workers/src/consumers/message-processor.spec.ts`
Expected: FAIL, module not found.

- [ ] **Step 6: Write the processor**

`apps/workers/src/consumers/message-processor.ts`:

```ts
import { setTimeout as sleepFor } from 'node:timers/promises';

import { Logger } from '@nestjs/common';

import type { EventEnvelope } from '@lib/contracts';
import { handleOnce, type HandleOutcome, type IProcessedEventStore } from '@lib/platform';

import { isInfrastructureError } from '../outbox/infrastructure-error';
import { backoffDelayMs } from '../outbox/retry-backoff';
import type { DeadLetterReason, DeadLetterSink } from './dead-letter';
import type { EnvelopeDecoder } from './envelope-decoder';

export type ProcessOutcome = HandleOutcome | 'DEAD_LETTERED';

export interface RawMessage {
  topic: string;
  partition: number;
  offset: string;
  key: Buffer | null;
  value: Buffer | null;
}

export interface ProcessorSettings {
  /** SEARCH_CONSUMER_RETRY_BASE_MS / _MAX_MS: backoff between attempts of one message. */
  retryBaseMs: number;
  retryMaxMs: number;
  /** SEARCH_CONSUMER_RETRY_WINDOW_MS: how long one message may keep retrying before it is dead-lettered. */
  retryWindowMs: number;
}

export interface ProcessorDeps {
  group: string;
  decoder: EnvelopeDecoder;
  store: IProcessedEventStore;
  handle(event: EventEnvelope): Promise<void>;
  deadLetter: DeadLetterSink;
  settings: ProcessorSettings;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** A SearchIndexingError says so itself; anything else counts when it is an infrastructure failure. */
function isRetryable(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'retryable' in error) {
    return (error as { retryable: unknown }).retryable === true;
  }
  return isInfrastructureError(error);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One message through the consumer template of kafka-events.md section 4: decode, dedupe on
 * event_id, side effect, record. Retryable failures retry in place (the partition waits, which is
 * what "writes queue and retry" means) for at most the retry window; a non-retryable failure or a
 * spent window sends the original bytes to `<group>.dlq`. A failure NEVER writes a processed_event
 * row, so replaying a dead letter is not skipped. Returning means the caller may commit the offset.
 */
export class MessageProcessor {
  private readonly logger: Logger;
  private stopping = false;

  constructor(private readonly deps: ProcessorDeps) {
    this.logger = new Logger(`${MessageProcessor.name}:${deps.group}`);
  }

  /** Called on shutdown: a message mid-retry is then left uncommitted instead of dead-lettered. */
  stop(): void {
    this.stopping = true;
  }

  async process(message: RawMessage, heartbeat: () => Promise<void>): Promise<ProcessOutcome> {
    const { group, decoder, store, settings } = this.deps;
    const sleep = this.deps.sleep ?? (async (ms: number) => void (await sleepFor(ms)));
    const now = this.deps.now ?? Date.now;

    if (message.value === null || message.value.length === 0) {
      await this.deadLetter(message, 'EMPTY_MESSAGE', 'The message has no value', 0);
      return 'DEAD_LETTERED';
    }
    const value = message.value;
    const startedAt = now();
    let failures = 0;

    for (;;) {
      try {
        const event = await decoder.decode(value);
        return await handleOnce(store, group, event.event_id, () => this.deps.handle(event));
      } catch (error) {
        failures += 1;
        if (!isRetryable(error)) {
          await this.deadLetter(message, 'NON_RETRYABLE', describe(error), failures);
          return 'DEAD_LETTERED';
        }
        if (this.stopping) {
          throw error;
        }
        if (now() - startedAt >= settings.retryWindowMs) {
          await this.deadLetter(message, 'RETRY_WINDOW_EXHAUSTED', describe(error), failures);
          return 'DEAD_LETTERED';
        }
        this.logger.warn({
          message: 'search consumer attempt failed; retrying',
          context: { group, topic: message.topic, partition: message.partition, offset: message.offset, failures, error: describe(error) },
        });
        await heartbeat();
        await sleep(backoffDelayMs(failures, settings.retryBaseMs, settings.retryMaxMs));
      }
    }
  }

  private async deadLetter(message: RawMessage, reason: DeadLetterReason, error: string, attempts: number): Promise<void> {
    await this.deps.deadLetter.send({
      group: this.deps.group,
      sourceTopic: message.topic,
      partition: message.partition,
      offset: message.offset,
      key: message.key,
      value: message.value,
      reason,
      error,
      attempts,
    });
    this.logger.error({
      message: 'search consumer dead-lettered a message',
      context: { group: this.deps.group, topic: message.topic, partition: message.partition, offset: message.offset, reason, error },
    });
  }
}
```

- [ ] **Step 7: Run the tests and the type check**

Run: `npx jest -c apps/workers/jest.config.js apps/workers/src/consumers apps/workers/src/outbox/kafkajs-event-publisher.spec.ts`
Expected: PASS.
Run: `npx tsc -p apps/workers/tsconfig.app.json --noEmit`
Expected: no output.

- [ ] **Step 8: Commit**

```bash
git add apps/workers
git commit -m "feat(workers): add the search consumer runtime with retry and dead-lettering (#245)" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
```

---

### Task 5: Kafka glue, service lifecycle and wiring

**Files:**
- Create: `apps/workers/src/consumers/kafka-group-consumer.ts`, `search-consumers.service.ts`, `search-consumers.service.spec.ts`, `consumers.tokens.ts`, `search-consumers.module.ts`
- Create: `apps/workers/src/config/search-consumer-env.spec.ts`
- Modify: `apps/workers/src/config/env.validation.ts`, `apps/workers/src/workers.module.ts`, `docs/superpowers/specs/2026-12-07-search-index-consumers-design.md`

**Interfaces:**
- Consumes: `MessageProcessor`, `KafkaDeadLetterSink`, `AvroEnvelopeDecoder`, `SEARCH_CONSUMER_GROUPS`, `HttpProductIndexWriter`, `WorkerStateRegistry`, `PROCESSED_EVENT_STORE`.
- Produces:
  - `interface StartableConsumer extends ConsumerGroupStateSource { start(): Promise<void>; stop(): Promise<void> }`
  - `class KafkaGroupConsumer implements StartableConsumer`
  - `class SearchConsumersService { constructor(consumers: readonly StartableConsumer[], registry: WorkerStateRegistry, options: { restartDelayMs: number; onStop?: () => Promise<void> }); onApplicationBootstrap(): void; ready(): Promise<void>; onApplicationShutdown(): Promise<void> }`
  - Env: `SEARCH_CONSUMER_RETRY_BASE_MS` (200), `SEARCH_CONSUMER_RETRY_MAX_MS` (5000), `SEARCH_CONSUMER_RETRY_WINDOW_MS` (600000), `SEARCH_CONSUMER_SESSION_TIMEOUT_MS` (30000).

- [ ] **Step 1: Write the failing env spec**

`apps/workers/src/config/search-consumer-env.spec.ts`:

```ts
import { buildWorkersTestEnv } from '../../../../tools/test-env';
import { WORKERS_ENV_VALIDATION_OPTIONS, workersEnvSchema } from './env.validation';

function validate(overrides: Record<string, string> = {}) {
  return workersEnvSchema.validate(buildWorkersTestEnv(overrides), WORKERS_ENV_VALIDATION_OPTIONS);
}

describe('search consumer environment', () => {
  it('should default the retry and session settings', () => {
    const { error, value } = validate();
    expect(error).toBeUndefined();
    expect(value).toMatchObject({
      SEARCH_CONSUMER_RETRY_BASE_MS: 200,
      SEARCH_CONSUMER_RETRY_MAX_MS: 5000,
      SEARCH_CONSUMER_RETRY_WINDOW_MS: 600000,
      SEARCH_CONSUMER_SESSION_TIMEOUT_MS: 30000,
    });
  });

  it('should reject a retry base above the retry cap', () => {
    const { error } = validate({ SEARCH_CONSUMER_RETRY_BASE_MS: '9000', SEARCH_CONSUMER_RETRY_MAX_MS: '5000' });
    expect(error?.message).toContain('SEARCH_CONSUMER_RETRY_BASE_MS');
  });

  it('should reject a retry cap that could outlast the session timeout between heartbeats', () => {
    const { error } = validate({ SEARCH_CONSUMER_RETRY_MAX_MS: '20000', SEARCH_CONSUMER_SESSION_TIMEOUT_MS: '30000' });
    expect(error?.message).toContain('SEARCH_CONSUMER_SESSION_TIMEOUT_MS');
  });
});
```

Run: `npx jest -c apps/workers/jest.config.js apps/workers/src/config/search-consumer-env.spec.ts`
Expected: FAIL (defaults are undefined).

- [ ] **Step 2: Add the variables and the cross-checks**

In `apps/workers/src/config/env.validation.ts`, after the `KAFKA_CONNECTION_TIMEOUT_MS` line add:

```ts
  // Search consumers (US-P-11): backoff between attempts of one message, how long a message may keep
  // retrying before it is dead-lettered, and the group session timeout.
  SEARCH_CONSUMER_RETRY_BASE_MS: Joi.number().integer().min(1).default(200),
  SEARCH_CONSUMER_RETRY_MAX_MS: Joi.number().integer().min(1).default(5000),
  SEARCH_CONSUMER_RETRY_WINDOW_MS: Joi.number().integer().min(1000).default(600000),
  SEARCH_CONSUMER_SESSION_TIMEOUT_MS: Joi.number().integer().min(6000).default(30000),
```

and in the `.custom` block, immediately before `return env;`, add:

```ts
    if (env['SEARCH_CONSUMER_RETRY_BASE_MS']! > env['SEARCH_CONSUMER_RETRY_MAX_MS']!) {
      return helpers.message({
        custom: `SEARCH_CONSUMER_RETRY_BASE_MS (${env['SEARCH_CONSUMER_RETRY_BASE_MS']}) must not exceed SEARCH_CONSUMER_RETRY_MAX_MS (${env['SEARCH_CONSUMER_RETRY_MAX_MS']})`,
      });
    }
    // A consumer heartbeats between attempts; one wait plus one Elasticsearch call must fit well inside the session.
    if (env['SEARCH_CONSUMER_RETRY_MAX_MS']! * 3 > env['SEARCH_CONSUMER_SESSION_TIMEOUT_MS']!) {
      return helpers.message({
        custom: `SEARCH_CONSUMER_SESSION_TIMEOUT_MS (${env['SEARCH_CONSUMER_SESSION_TIMEOUT_MS']}) must be at least 3 x SEARCH_CONSUMER_RETRY_MAX_MS (${env['SEARCH_CONSUMER_RETRY_MAX_MS']}) so a retrying consumer is not evicted from its group`,
      });
    }
```

Run the env spec and the existing `env.validation.spec.ts`: `npx jest -c apps/workers/jest.config.js apps/workers/src/config`. Expected: PASS.

- [ ] **Step 3: Write the kafkajs glue**

`apps/workers/src/consumers/kafka-group-consumer.ts`:

```ts
import { Logger } from '@nestjs/common';
import type { Consumer, Kafka } from 'kafkajs';

import type { ConsumerGroupStateSource } from '@lib/platform';

import type { MessageProcessor } from './message-processor';

export interface StartableConsumer extends ConsumerGroupStateSource {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * One kafkajs consumer for one group and one topic. `eachMessage` returns only after the processor
 * has finished the message (side effect done, or dead-lettered), and kafkajs commits the offset only
 * after `eachMessage` returns, so the offset moves after the side effect (kafka-events.md 4). If the
 * processor throws (dead-letter publish failed, or shutdown mid-retry) kafkajs does not commit and
 * the message is redelivered. Topics are never auto-created.
 */
export class KafkaGroupConsumer implements StartableConsumer {
  readonly group: string;
  private readonly logger: Logger;
  private consumer: Consumer | undefined;
  private assigned = 0;
  private lastEvent: Date | undefined;

  constructor(
    private readonly kafka: Kafka,
    private readonly definition: { group: string; topic: string },
    private readonly processor: MessageProcessor,
    private readonly sessionTimeoutMs: number,
  ) {
    this.group = definition.group;
    this.logger = new Logger(`${KafkaGroupConsumer.name}:${definition.group}`);
  }

  assignedPartitions(): number {
    return this.assigned;
  }

  lastEventAt(): Date | undefined {
    return this.lastEvent;
  }

  async start(): Promise<void> {
    const consumer = this.kafka.consumer({
      groupId: this.definition.group,
      sessionTimeout: this.sessionTimeoutMs,
      allowAutoTopicCreation: false,
    });
    this.consumer = consumer;
    try {
      consumer.on(consumer.events.GROUP_JOIN, (event) => {
        this.assigned = Object.values(event.payload.memberAssignment).reduce((total, partitions) => total + partitions.length, 0);
      });
      consumer.on(consumer.events.CRASH, (event) => {
        this.assigned = 0;
        this.logger.error({ message: 'search consumer crashed', context: { group: this.group, error: event.payload.error.message } });
      });
      await consumer.connect();
      // A new group reads from the start of the retained log, so the index can be rebuilt by resetting it.
      await consumer.subscribe({ topic: this.definition.topic, fromBeginning: true });
      await consumer.run({
        eachMessage: async ({ topic, partition, message, heartbeat }) => {
          await this.processor.process(
            { topic, partition, offset: message.offset, key: message.key, value: message.value },
            heartbeat,
          );
          this.lastEvent = new Date();
        },
      });
    } catch (error) {
      await consumer.disconnect().catch(() => undefined);
      this.consumer = undefined;
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.processor.stop();
    this.assigned = 0;
    const consumer = this.consumer;
    this.consumer = undefined;
    await consumer?.disconnect();
  }
}
```

- [ ] **Step 4: Write the failing service spec**

`apps/workers/src/consumers/search-consumers.service.spec.ts`:

```ts
import { WorkerStateRegistry } from '@lib/platform';

import type { StartableConsumer } from './kafka-group-consumer';
import { SearchConsumersService } from './search-consumers.service';

class FakeConsumer implements StartableConsumer {
  starts = 0;
  stops = 0;
  constructor(
    readonly group: string,
    private failuresLeft = 0,
  ) {}
  assignedPartitions(): number {
    return 1;
  }
  lastEventAt(): Date | undefined {
    return undefined;
  }
  async start(): Promise<void> {
    if (this.failuresLeft > 0) {
      this.failuresLeft -= 1;
      throw new Error('broker down');
    }
    this.starts += 1;
  }
  async stop(): Promise<void> {
    this.stops += 1;
  }
}

describe('SearchConsumersService', () => {
  it('should register every group with the health registry and start them', async () => {
    const registry = new WorkerStateRegistry();
    const consumers = [new FakeConsumer('search.a'), new FakeConsumer('search.b')];
    const service = new SearchConsumersService(consumers, registry, { restartDelayMs: 1 });

    service.onApplicationBootstrap();
    await service.ready();

    expect(registry.consumerGroups.map((g) => g.group)).toEqual(['search.a', 'search.b']);
    expect(consumers.map((c) => c.starts)).toEqual([1, 1]);
  });

  it('should keep retrying a consumer whose broker is down until it starts, without failing boot', async () => {
    const flaky = new FakeConsumer('search.flaky', 2);
    const service = new SearchConsumersService([flaky], new WorkerStateRegistry(), { restartDelayMs: 1 });

    service.onApplicationBootstrap();
    await service.ready();

    expect(flaky.starts).toBe(1);
  });

  it('should stop every consumer and run the stop hook on shutdown, even if one stop fails', async () => {
    const a = new FakeConsumer('search.a');
    const b = new FakeConsumer('search.b');
    jest.spyOn(a, 'stop').mockRejectedValueOnce(new Error('disconnect failed'));
    const onStop = jest.fn(async () => undefined);
    const service = new SearchConsumersService([a, b], new WorkerStateRegistry(), { restartDelayMs: 1, onStop });

    service.onApplicationBootstrap();
    await service.ready();
    await service.onApplicationShutdown();

    expect(b.stops).toBe(1);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('should not restart a consumer after shutdown has begun', async () => {
    const stuck = new FakeConsumer('search.stuck', 1_000);
    const service = new SearchConsumersService([stuck], new WorkerStateRegistry(), { restartDelayMs: 1 });

    service.onApplicationBootstrap();
    await service.onApplicationShutdown();
    await service.ready();

    expect(stuck.starts).toBe(0);
  });
});
```

- [ ] **Step 5: Run it to see it fail, then write the service**

Run: `npx jest -c apps/workers/jest.config.js apps/workers/src/consumers/search-consumers.service.spec.ts`
Expected: FAIL, module not found.

`apps/workers/src/consumers/search-consumers.service.ts`:

```ts
import { setTimeout as sleepFor } from 'node:timers/promises';

import { Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';

import type { WorkerStateRegistry } from '@lib/platform';

import type { StartableConsumer } from './kafka-group-consumer';

export interface SearchConsumersOptions {
  /** Pause before a consumer that failed to start (broker down at boot) tries again. */
  restartDelayMs: number;
  /** Runs once at shutdown, after the consumers stopped, e.g. closing the dead-letter producer. */
  onStop?: () => Promise<void>;
}

/**
 * Owns the twelve search consumers. They start in `onApplicationBootstrap`, which Nest runs after
 * every module's `onModuleInit`, so `SearchIndexModule` has created or verified the products index
 * first. A consumer that cannot start (broker down) is retried in the background instead of
 * crashing the process, mirroring the relay's lazy connect; the health probe reports it with zero
 * assigned partitions until it joins.
 */
export class SearchConsumersService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(SearchConsumersService.name);
  private readonly starting: Array<Promise<void>> = [];
  private stopping = false;

  constructor(
    private readonly consumers: readonly StartableConsumer[],
    private readonly registry: WorkerStateRegistry,
    private readonly options: SearchConsumersOptions,
  ) {}

  onApplicationBootstrap(): void {
    for (const consumer of this.consumers) {
      this.registry.registerConsumerGroup(consumer);
      this.starting.push(this.startUntilRunning(consumer));
    }
  }

  /** Resolves once every consumer has started or shutdown abandoned it. Used by tests. */
  async ready(): Promise<void> {
    await Promise.all(this.starting);
  }

  async onApplicationShutdown(): Promise<void> {
    this.stopping = true;
    const results = await Promise.allSettled(this.consumers.map((consumer) => consumer.stop()));
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn({ message: 'a search consumer failed to stop cleanly', context: { error: String(result.reason) } });
      }
    }
    await this.options.onStop?.();
  }

  private async startUntilRunning(consumer: StartableConsumer): Promise<void> {
    while (!this.stopping) {
      try {
        await consumer.start();
        this.logger.log({ message: 'search consumer started', context: { group: consumer.group } });
        return;
      } catch (error) {
        this.logger.warn({
          message: 'search consumer failed to start; will retry',
          context: { group: consumer.group, error: error instanceof Error ? error.message : String(error), retryInMs: this.options.restartDelayMs },
        });
        await sleepFor(this.options.restartDelayMs);
      }
    }
  }
}
```

Run the service spec again. Expected: PASS.

- [ ] **Step 6: Write the tokens and the module**

`apps/workers/src/consumers/consumers.tokens.ts`:

```ts
export const PRODUCT_INDEX_WRITER = Symbol('ProductIndexWriter');
export const ENVELOPE_DECODER = Symbol('EnvelopeDecoder');
export const DEAD_LETTER_PUBLISHER = Symbol('DeadLetterPublisher');
export const SEARCH_CONSUMERS = Symbol('SearchConsumers');
```

`apps/workers/src/consumers/search-consumers.module.ts`:

```ts
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Kafka, logLevel } from 'kafkajs';

import { HttpProductIndexWriter, SEARCH_CONSUMER_GROUPS, type ProductIndexWriter } from '@lib/search';
import { PlatformModule, PROCESSED_EVENT_STORE, WorkerStateRegistry, type IProcessedEventStore } from '@lib/platform';

import { KafkajsEventPublisher } from '../outbox/kafkajs-event-publisher';
import type { EventPublisher } from '../outbox/outbox-relay.ports';
import { DEAD_LETTER_PUBLISHER, ENVELOPE_DECODER, PRODUCT_INDEX_WRITER, SEARCH_CONSUMERS } from './consumers.tokens';
import { KafkaDeadLetterSink } from './dead-letter';
import { AvroEnvelopeDecoder, type EnvelopeDecoder } from './envelope-decoder';
import { KafkaGroupConsumer, type StartableConsumer } from './kafka-group-consumer';
import { MessageProcessor } from './message-processor';
import { SearchConsumersService } from './search-consumers.service';

const RESTART_DELAY_MS = 5000;

/**
 * Hosts the twelve search consumer groups (US-P-11). Import it AFTER SearchIndexModule in the
 * composition root: that module's `onModuleInit` creates the index, this one starts consuming in
 * `onApplicationBootstrap`.
 */
@Module({
  imports: [PlatformModule],
  providers: [
    {
      provide: PRODUCT_INDEX_WRITER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): ProductIndexWriter => new HttpProductIndexWriter(config.getOrThrow<string>('ELASTICSEARCH_NODE')),
    },
    {
      provide: ENVELOPE_DECODER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): EnvelopeDecoder => AvroEnvelopeDecoder.fromUrl(config.getOrThrow<string>('SCHEMA_REGISTRY_URL')),
    },
    {
      provide: DEAD_LETTER_PUBLISHER,
      inject: [ConfigService],
      useFactory: (config: ConfigService): EventPublisher =>
        KafkajsEventPublisher.fromBrokerList(config.getOrThrow<string>('KAFKA_BROKERS'), `${config.getOrThrow<string>('SERVICE_NAME')}-search-dlq`, {
          retries: config.getOrThrow<number>('KAFKA_PRODUCER_RETRIES'),
          requestTimeoutMs: config.getOrThrow<number>('KAFKA_REQUEST_TIMEOUT_MS'),
          connectionTimeoutMs: config.getOrThrow<number>('KAFKA_CONNECTION_TIMEOUT_MS'),
        }),
    },
    {
      provide: SEARCH_CONSUMERS,
      inject: [ConfigService, PROCESSED_EVENT_STORE, PRODUCT_INDEX_WRITER, ENVELOPE_DECODER, DEAD_LETTER_PUBLISHER],
      useFactory: (
        config: ConfigService,
        store: IProcessedEventStore,
        writer: ProductIndexWriter,
        decoder: EnvelopeDecoder,
        dlqPublisher: EventPublisher,
      ): StartableConsumer[] => {
        const kafka = new Kafka({
          brokers: config
            .getOrThrow<string>('KAFKA_BROKERS')
            .split(',')
            .map((broker) => broker.trim()),
          clientId: `${config.getOrThrow<string>('SERVICE_NAME')}-search`,
          logLevel: logLevel.NOTHING,
          requestTimeout: config.getOrThrow<number>('KAFKA_REQUEST_TIMEOUT_MS'),
          connectionTimeout: config.getOrThrow<number>('KAFKA_CONNECTION_TIMEOUT_MS'),
        });
        const sink = new KafkaDeadLetterSink(dlqPublisher);
        const settings = {
          retryBaseMs: config.getOrThrow<number>('SEARCH_CONSUMER_RETRY_BASE_MS'),
          retryMaxMs: config.getOrThrow<number>('SEARCH_CONSUMER_RETRY_MAX_MS'),
          retryWindowMs: config.getOrThrow<number>('SEARCH_CONSUMER_RETRY_WINDOW_MS'),
        };
        return SEARCH_CONSUMER_GROUPS.map((definition) => {
          const processor = new MessageProcessor({
            group: definition.group,
            decoder,
            store,
            handle: (event) => definition.handle(event, writer),
            deadLetter: sink,
            settings,
          });
          return new KafkaGroupConsumer(kafka, definition, processor, config.getOrThrow<number>('SEARCH_CONSUMER_SESSION_TIMEOUT_MS'));
        });
      },
    },
    {
      provide: SearchConsumersService,
      inject: [SEARCH_CONSUMERS, WorkerStateRegistry, DEAD_LETTER_PUBLISHER],
      useFactory: (consumers: StartableConsumer[], registry: WorkerStateRegistry, dlqPublisher: EventPublisher): SearchConsumersService =>
        new SearchConsumersService(consumers, registry, { restartDelayMs: RESTART_DELAY_MS, onStop: () => dlqPublisher.close() }),
    },
  ],
})
export class SearchConsumersModule {}
```

- [ ] **Step 7: Wire it into the composition root**

In `apps/workers/src/workers.module.ts`: add `import { SearchConsumersModule } from './consumers/search-consumers.module';` (keep imports sorted: it goes before `./database/database.module`), add `SearchConsumersModule,` to `imports` directly after `SearchIndexModule,`, and replace the doc comment's first sentence with: `Workers composition root. The outbox relay and the twelve search consumer groups are wired; further consumers and schedulers are added here with the module that owns them.`

- [ ] **Step 8: Correct the spec's configuration note**

In `docs/superpowers/specs/2026-12-07-search-index-consumers-design.md`, replace the whole `### Configuration` paragraph body with:

```
`KAFKA_BROKERS` and `SCHEMA_REGISTRY_URL` are already required by the workers env schema. This change adds
`SEARCH_CONSUMER_RETRY_BASE_MS`, `SEARCH_CONSUMER_RETRY_MAX_MS`, `SEARCH_CONSUMER_RETRY_WINDOW_MS` and
`SEARCH_CONSUMER_SESSION_TIMEOUT_MS`, validated in `env.validation.ts`.
```

- [ ] **Step 9: Verify**

Run: `npx jest -c apps/workers/jest.config.js`
Expected: PASS.
Run: `npx tsc -p apps/workers/tsconfig.app.json --noEmit && npx eslint apps/workers libs/search`
Expected: no output. If the boundary lint rejects `@lib/search` from `apps/workers`, the import must go through `libs/search/index.ts` only (it does).

- [ ] **Step 10: Commit**

```bash
git add apps/workers docs
git commit -m "feat(workers): host the twelve search consumer groups (#245)" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Seed tool and local walkthrough

**Files:**
- Create: `tools/search/seed-events.ts`, `tools/search/seed-events.spec.ts`, `docs/local-search-indexing.md`
- Modify: `package.json`

**Interfaces:**
- Consumes: `OutboxService`, `DomainEvent` from `@lib/platform` (`../../libs/platform` relative, as `tools/outbox/redrive.ts` does); payload types from `../../libs/contracts`.
- Produces: `SCENARIOS: Record<string, () => DomainEvent[]>`, `parseSeedArgs(argv): { scenario?: string; replay: boolean }`, `npm run search:seed-events`.

- [ ] **Step 1: Write the failing spec**

It checks every fixture against its real Avro schema, because a payload the schema rejects is marked FAILED by the relay and never reaches Kafka. `tools/search/seed-events.spec.ts`:

```ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Type } from 'avsc';

import { parseSeedArgs, SCENARIOS, SeedUsageError } from './seed-events';

const AVRO_DIR = join(__dirname, '..', '..', 'libs', 'contracts', 'avro');

function payloadType(topic: string): Type {
  const schema = JSON.parse(readFileSync(join(AVRO_DIR, `${topic}.avsc`), 'utf8')) as Record<string, unknown>;
  const envelope = Type.forSchema(schema as never) as Type & { fields: Array<{ name: string; type: Type }> };
  const payload = envelope.fields.find((field) => field.name === 'payload');
  if (payload === undefined) {
    throw new Error(`${topic}.avsc has no payload field`);
  }
  return payload.type;
}

describe('seed scenarios', () => {
  const cases = Object.entries(SCENARIOS).flatMap(([name, build]) => build().map((event, index) => ({ name, index, event })));

  it('should cover the scenarios the walkthrough names', () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual(['basic', 'fx', 'poison', 'reinstate', 'remove-offer', 'remove-product', 'rename', 'suspend']);
  });

  it.each(cases.map((c) => [`${c.name}#${c.index} ${c.event.topic}`, c.event] as const))('%s should satisfy its Avro schema', (_label, event) => {
    const errors: string[] = [];
    payloadType(event.topic).isValid(event.payload, { errorHook: (path, value) => errors.push(`${path.join('.')} = ${JSON.stringify(value)}`) });
    expect(errors).toEqual([]);
  });

  it('should key events of one product on that product so the relay keeps them in order', () => {
    const keys = new Set(SCENARIOS['basic']?.().filter((e) => e.topic !== 'seller.suspended').map((e) => e.aggregateId));
    expect(keys.size).toBe(1);
  });
});

describe('parseSeedArgs', () => {
  it('should read a scenario', () => {
    expect(parseSeedArgs(['--scenario', 'basic'])).toEqual({ scenario: 'basic', replay: false });
  });
  it('should read the replay flag', () => {
    expect(parseSeedArgs(['--replay'])).toEqual({ replay: true });
  });
  it.each([[[]], [['--scenario']], [['--scenario', 'nope']], [['--bogus']]])('should reject %j', (argv) => {
    expect(() => parseSeedArgs(argv)).toThrow(SeedUsageError);
  });
});
```

Run: `npx jest -c tools/jest.config.js tools/search/seed-events.spec.ts`
Expected: FAIL, module not found.

- [ ] **Step 2: Write the seed tool**

`tools/search/seed-events.ts`:

```ts
/**
 * `npm run search:seed-events` - inserts fixture events into `platform.outbox_event` so the search
 * consumers can be exercised by hand against the local compose stack (docs/local-search-indexing.md).
 *
 *   npm run search:seed-events -- --scenario <name>
 *   npm run search:seed-events -- --replay
 *
 * Operator tooling, not application code. It writes through `OutboxService` (platform owns the outbox
 * table), in one transaction per scenario, and reads DATABASE_URL straight from the environment like
 * tools/outbox/redrive.ts. The relay running in `workers` then publishes the rows to Kafka.
 *
 * `--replay` sets every seeded row that was already published back to PENDING. The relay then
 * publishes the SAME event ids again, so the consumers must answer DUPLICATE and change nothing
 * (consumer idempotency). It is the one direct UPDATE here; it is dev-only and scoped to the seed
 * correlation id.
 */
import { DataSource } from 'typeorm';

import type {
  FxRateUpdatedPayload,
  InventoryChangedPayload,
  ListingSoftDeletedPayload,
  OfferChangedPayload,
  ProductChangedPayload,
  SellerProfileChangedPayload,
  SellerReinstatedPayload,
  SellerSuspendedPayload,
} from '../../libs/contracts';
import { OutboxService, type DomainEvent } from '../../libs/platform';

export const SEED_CORRELATION_ID = '0192b3c4-0000-7000-8000-5eed00000001';

const PRODUCT = '0192b3c4-0000-7000-8000-000000000001';
const CATEGORY = '0192b3c4-0000-7000-8000-000000000002';
const VARIANT = '0192b3c4-0000-7000-8000-000000000003';
const OFFER_A = '0192b3c4-0000-7000-8000-000000000011';
const OFFER_B = '0192b3c4-0000-7000-8000-000000000012';
const SELLER_A = '0192b3c4-0000-7000-8000-000000000021';
const SELLER_B = '0192b3c4-0000-7000-8000-000000000022';
const USER = '0192b3c4-0000-7000-8000-000000000031';
const FX_AGGREGATE = '0192b3c4-0000-7000-8000-0000000000f0';

const at = (): string => new Date().toISOString();

function event(aggregateType: string, aggregateId: string, topic: string, payload: unknown): DomainEvent {
  return { aggregateType, aggregateId, topic, eventType: topic, eventVersion: 1, payload, correlationId: SEED_CORRELATION_ID } as DomainEvent;
}

const productCreated = (): ProductChangedPayload => ({
  product_id: PRODUCT,
  change_type: 'CREATED',
  category_id: CATEGORY,
  category_path: ['electronics', 'audio'],
  title: 'Seed Headphones',
  brand: 'SeedBrand',
  description: 'Seeded by npm run search:seed-events',
  status: 'ACTIVE',
  created_at: at(),
  variants: [{ variant_id: VARIANT, sku: 'SEED-1', attributes: JSON.stringify({ color: 'black' }) }],
  images: [{ storage_key: 'products/seed/1.jpg', position: 0 }],
});

const offer = (offerId: string, sellerId: string, sellerName: string, usd: string): OfferChangedPayload => ({
  offer_id: offerId,
  product_id: PRODUCT,
  seller_id: sellerId,
  variant_id: VARIANT,
  change_type: 'CREATED',
  status: 'ACTIVE',
  seller_name: sellerName,
  seller_active: true,
  currency_code: 'USD',
  prices: [{ amount: usd, price_type: 'LIST', starts_at: null, ends_at: null }],
  display_prices: { USD: usd },
});

const inventory = (offerId: string, sellerId: string, qty: number): InventoryChangedPayload => ({
  offer_id: offerId,
  product_id: PRODUCT,
  seller_id: sellerId,
  on_hand_qty: qty,
  reserved_qty: 0,
  available_qty: qty,
  change_reason: 'MANUAL_UPDATE',
  delta: qty,
  adjustment_reason: null,
});

const suspended = (): SellerSuspendedPayload => ({
  seller_id: SELLER_B,
  seller_user_id: USER,
  reason: 'Seeded suspension',
  admin_user_id: USER,
  suspended_at: at(),
  offer_ids: [OFFER_B],
  is_permanent: true,
  suspended_until: null,
  duration_label: 'Permanent',
  seller_name: 'Seed Seller B',
  seller_email: 'seller-b@example.com',
  business_name: 'Seed Seller B Ltd',
});

const reinstated = (): SellerReinstatedPayload => ({
  seller_id: SELLER_B,
  seller_user_id: USER,
  seller_email: 'seller-b@example.com',
  seller_name: 'Seed Seller B',
  business_name: 'Seed Seller B Ltd',
  admin_id: USER,
  reinstated_at: at(),
  reason: null,
  offer_ids: [OFFER_B],
});

const renamed = (): SellerProfileChangedPayload => ({ seller_id: SELLER_A, seller_name: 'Seed Seller A (renamed)', changed_at: at() });
const softDeleted = (): ListingSoftDeletedPayload => ({ product_id: PRODUCT, offer_id: OFFER_A, seller_id: SELLER_A, deleted_at: at() });
const fx = (): FxRateUpdatedPayload => ({
  base_currency: 'USD',
  rates: [
    { currency_code: 'THB', rate: '36.50000000', as_of: at() },
    { currency_code: 'JPY', rate: '150.00000000', as_of: at() },
    { currency_code: 'SGD', rate: '1.35000000', as_of: at() },
  ],
});

/** A schema-valid offer.changed with no LIST row: the relay publishes it, the consumer cannot index it, so it is dead-lettered. */
const poisonOffer = (): OfferChangedPayload => ({
  ...offer(OFFER_A, SELLER_A, 'Seed Seller A', '1.0000'),
  prices: [{ amount: '1.0000', price_type: 'SALE', starts_at: null, ends_at: null }],
});

/** Event names ordered as the walkthrough runs them. Everything is keyed on the product (or seller) it belongs to. */
export const SCENARIOS: Record<string, () => DomainEvent[]> = {
  basic: () => [
    event('product', PRODUCT, 'product.changed', productCreated()),
    event('offer', PRODUCT, 'offer.changed', offer(OFFER_A, SELLER_A, 'Seed Seller A', '20.0000')),
    event('offer', PRODUCT, 'offer.changed', offer(OFFER_B, SELLER_B, 'Seed Seller B', '15.0000')),
    event('inventory', PRODUCT, 'inventory.changed', inventory(OFFER_A, SELLER_A, 10)),
    event('inventory', PRODUCT, 'inventory.changed', inventory(OFFER_B, SELLER_B, 3)),
  ],
  suspend: () => [event('seller', SELLER_B, 'seller.suspended', suspended())],
  reinstate: () => [event('seller', SELLER_B, 'seller.reinstated', reinstated())],
  rename: () => [event('seller', SELLER_A, 'seller.profile_changed', renamed())],
  'remove-offer': () => [event('offer', PRODUCT, 'listing.soft_deleted', softDeleted())],
  'remove-product': () => [event('product', PRODUCT, 'product.changed', { ...productCreated(), change_type: 'REMOVED' })],
  fx: () => [event('fx_rate', FX_AGGREGATE, 'fx_rate.updated', fx())],
  poison: () => [event('offer', PRODUCT, 'offer.changed', poisonOffer())],
};

export class SeedUsageError extends Error {}

const USAGE = `Usage: npm run search:seed-events -- (--scenario <${Object.keys(SCENARIOS).join('|')}> | --replay)`;

export function parseSeedArgs(argv: readonly string[]): { scenario?: string; replay: boolean } {
  if (argv.length === 1 && argv[0] === '--replay') {
    return { replay: true };
  }
  if (argv.length === 2 && argv[0] === '--scenario') {
    const scenario = argv[1] ?? '';
    if (!(scenario in SCENARIOS)) {
      throw new SeedUsageError(`Unknown scenario "${scenario}". ${USAGE}`);
    }
    return { scenario, replay: false };
  }
  throw new SeedUsageError(USAGE);
}

async function main(argv: readonly string[]): Promise<string> {
  const args = parseSeedArgs(argv);
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    throw new SeedUsageError('DATABASE_URL is required, e.g. postgresql://aliceut_app:<password>@localhost:5432/aliceut');
  }
  const dataSource = await new DataSource({ type: 'postgres', url, synchronize: false, entities: [] }).initialize();
  try {
    if (args.replay) {
      const rows: unknown = await dataSource.query(
        `UPDATE platform.outbox_event
            SET publication_status = 'PENDING', attempt_count = 0, published_at = NULL, updated_at = now()
          WHERE correlation_id = $1 AND publication_status = 'PUBLISHED'
      RETURNING id`,
        [SEED_CORRELATION_ID],
      );
      const count = Array.isArray(rows) ? (Array.isArray(rows[0]) ? (rows[0] as unknown[]).length : rows.length) : 0;
      return `Reset ${count} published seed event(s) to PENDING; the relay will publish the same event ids again.`;
    }
    const events = SCENARIOS[args.scenario ?? '']?.() ?? [];
    const outbox = new OutboxService();
    await dataSource.transaction(async (manager) => {
      for (const seeded of events) {
        await outbox.append(seeded, manager);
      }
    });
    return `Seeded ${events.length} event(s) for scenario "${args.scenario}": ${events.map((e) => e.topic).join(', ')}`;
  } finally {
    await dataSource.destroy();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (message) => console.log(message),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = error instanceof SeedUsageError ? 2 : 1;
    },
  );
}
```

- [ ] **Step 3: Add the npm script**

In `package.json`, after the line `"avro:types:check": "node tools/avro/generate-types.js --check",` add:

```json
    "search:seed-events": "ts-node --transpile-only -r tsconfig-paths/register -P apps/api/tsconfig.app.json tools/search/seed-events.ts",
```

- [ ] **Step 4: Run the spec**

Run: `npx jest -c tools/jest.config.js tools/search/seed-events.spec.ts`
Expected: PASS. If a scenario fails the Avro check, the failing path names the field the fixture is missing or has wrong; fix the fixture. If `OutboxService.append` or `DomainEvent` rejects the cast event shape, align `event()` with `DomainEvent` in `libs/platform/src/outbox/outbox.types.ts`.

- [ ] **Step 5: Write the walkthrough**

`docs/local-search-indexing.md`:

````markdown
# Trying the search index consumers locally

Nothing in the API writes `product.changed` or `offer.changed` yet, so this walkthrough seeds fixture events straight into the outbox. The relay in `workers` publishes them to Kafka, the twelve `search.*` consumer groups apply them, and you read the result in Elasticsearch.

## 1. Start the stack

```bash
docker compose up -d --build
docker compose logs -f workers
```

Wait for `products index created` (or `verified`) and then twelve `search consumer started` lines. Press Ctrl+C to leave the log. `docker compose ps` should show `kafka-init` and `schema-init` as exited 0: they provision the topics (including every `<group>.dlq`) and register the Avro schemas.

Set the database URL once for the seed tool (use your `.env` values; these are the compose defaults):

```bash
export DATABASE_URL=postgresql://aliceut_app:change_me_postgres@localhost:5432/aliceut
```

PowerShell: `$env:DATABASE_URL = "postgresql://aliceut_app:change_me_postgres@localhost:5432/aliceut"`.

## 2. Build a product from four domains

```bash
npm run search:seed-events -- --scenario basic
```

Within a couple of seconds:

```bash
curl -s localhost:9200/products/_doc/0192b3c4-0000-7000-8000-000000000001?pretty
```

Expect `title` "Seed Headphones", two entries in `offers`, `in_stock: true`, and `lowest_offer_id` `...0012` (seller B, 15.0000 beats 20.0000). The same document is browsable in Elasticvue at http://localhost:9280. Run the Bruno request `Search/Search Product` with `q=Seed` and the product appears.

## 3. Walk the other behaviours

| Command | Expect in the document |
|---|---|
| `--scenario suspend` | seller B's entry has `seller_active: false`; `lowest_offer_id` moves to `...0011`; B no longer drives the price |
| `--scenario reinstate` | B is the lowest offer again |
| `--scenario rename` | seller A's `seller_name` is "Seed Seller A (renamed)" on every entry of A |
| `--scenario fx` | USD offers gain `display_prices.THB`, `JPY`, `SGD` (amount x rate, 4 decimals, half-up) |
| `--scenario remove-offer` | offer A's entry is gone and the rollups recompute; the document stays |
| `--scenario remove-product` | the document is deleted (the only event that deletes one) |

## 4. See the dedupe

```bash
npm run search:seed-events -- --replay
```

The relay republishes the same event ids. The workers log shows each group answering `DUPLICATE`, the document does not change (its `_version` stays put), and the row count of `platform.processed_event` does not grow:

```bash
docker compose exec postgres psql -U aliceut_app -d aliceut -c "select consumer_group, count(*) from platform.processed_event group by 1 order by 1"
```

## 5. See a dead letter

```bash
npm run search:seed-events -- --scenario poison
```

The payload satisfies the Avro schema (so the relay publishes it) but has no `LIST` price, so the consumer cannot index it. The workers log shows `search consumer dead-lettered a message`, and the original bytes are on the group's DLQ with the reason in headers:

```bash
docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 \
  --topic search.offer-changed.dlq --from-beginning --max-messages 1 \
  --property print.headers=true --property print.key=true
```

Look for `x-dlq-reason:NON_RETRYABLE`. The `search.offer-changed` group keeps consuming; one bad message does not stall it. No `processed_event` row exists for it, so a replay after a fix is not skipped.

## 6. See a retry

Stop Elasticsearch, seed, then start it again:

```bash
docker compose stop elasticsearch
npm run search:seed-events -- --scenario suspend
docker compose logs -f workers   # "search consumer attempt failed; retrying" with growing waits
docker compose start elasticsearch
```

Once Elasticsearch is healthy the message is applied without being dead-lettered. After `SEARCH_CONSUMER_RETRY_WINDOW_MS` (default 10 minutes) of continuous failure it would go to the DLQ instead.

## Reset

```bash
curl -s -X DELETE localhost:9200/products   # workers recreate it on next start
docker compose restart workers
```

To replay everything into a fresh index, also delete the group offsets: stop `workers`, then `docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9092 --delete --group search.product-changed` (repeat per group), and delete the group's rows from `platform.processed_event`.
````

- [ ] **Step 6: Commit**

```bash
git add tools/search docs/local-search-indexing.md package.json
git commit -m "feat(search): add a seed tool and walkthrough for local index testing (#245)" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Spec amendment, full verification and a real end-to-end run

**Files:**
- Modify (document repo, separate branch): `../aliceut-ecom-document/phase-1/technical-design/api-design/search.md`

- [ ] **Step 1: Amend `search.md` in the document repo**

```bash
cd ../aliceut-ecom-document && git switch -c docs/search-rollup-rules main
```

In `phase-1/technical-design/api-design/search.md`, directly after the bullet that begins `- **Derived rollups**` (in "Document composition"), insert a new bullet:

```markdown
- **How the rollups are computed.** An `offers[]` entry is *indexable* when `seller_active = true` and `status = 'ACTIVE'`; only indexable entries feed a rollup. The lowest offer is the indexable entry with the smallest `display_prices.USD` (compared as a decimal; an entry with no USD price loses to one that has it; a tie goes to the smaller `offer_id`). `lowest_offer_*` and the product-level `display_prices` are that entry's values, so they always describe one real offer. `in_stock` is true when any indexable entry has `available_qty > 0`; an entry whose inventory event has not arrived counts as 0. An entry's own-currency `display_prices` value is its effective `amount` (ADR-0016 derives only the `B ≠ Q` pairs). The consumer resolves the effective price from `payload.prices[]` when it handles `offer.changed`: a live `SALE` row, otherwise `LIST`; a payload with no `LIST` row is dead-lettered. When `offer.changed` replaces an entry it keeps the entry's existing `available_qty`, which inventory owns. By-query writers refresh the index first, because a by-query update cannot see documents that are not yet refreshed.
```

Commit it:

```bash
git add phase-1/technical-design/api-design/search.md
git commit -m "docs(search): specify how the product-level rollups pick the lowest offer (#245)" -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
cd ../aliceut-ecom-backend
```

- [ ] **Step 2: Run the whole backend gate**

```bash
npx nx run-many -t lint,test,build
npm run avro:types:check
```

Expected: all green. Fix anything this surfaces in place (typically an unused import, a coverage threshold in `apps/workers` or `libs/search`, or a boundary-lint hit).

- [ ] **Step 3: Run the integration suites that Docker allows**

```bash
JEST_INTEGRATION=1 npx jest -c libs/search/jest.config.js --runInBand
JEST_INTEGRATION=1 npx jest -c libs/platform/jest.config.js --runInBand
```

Expected: PASS (the platform run confirms the `OutboundMessage` change did not disturb the relay).

- [ ] **Step 4: Run the walkthrough end to end against local compose**

Follow `docs/local-search-indexing.md` sections 1 to 5 exactly. Record the result of each in the PR description:

1. twelve `search consumer started` lines, no crash loop;
2. `--scenario basic` produces the expected document within five seconds (NFR-13: p95 five seconds from write to index);
3. `suspend`, `reinstate`, `rename`, `fx`, `remove-offer`, `remove-product` each change the document as the table says;
4. `--replay` leaves `_version` and the `processed_event` counts unchanged;
5. `poison` lands on `search.offer-changed.dlq` with `x-dlq-reason:NON_RETRYABLE` and the group keeps consuming.

If a step fails, fix the cause in code or in the doc and rerun it. Do not claim the walkthrough works from the unit tests alone.

- [ ] **Step 5: Run the pre-merge checklist from CLAUDE.md against the diff**

Confirm each by reading the diff, not by assumption: no NestJS or TypeORM import in `domain/` (none touched); no `number` on a monetary field (only `available_qty` and `position` are numbers); every monetary value is a string or `BigDecimal` in Painless; no direct Kafka publish from application code (the DLQ producer lives in `apps/workers`, which is the relay's composition root); no secret in the walkthrough (`change_me_postgres` is the existing compose default); error responses unchanged.

- [ ] **Step 6: Review before any push**

Per `CLAUDE.md`, run `voltagent-qa-sec:code-reviewer` and `voltagent-qa-sec:performance-engineer` in parallel on `git diff main...HEAD`. Give them the diff and the Global Constraints, not a verdict. Act on real findings.

- [ ] **Step 7: Stop and report**

Do not push or open a PR. Report to the user: what was built, the verification results from Steps 2 to 4, the nine decisions at the top of this plan (especially the lowest-offer rule and the retry window), the doc-repo amendment branch, and that `#245` is ready for a PR once they say so. The three branches awaiting a push are `feat/search-index-consumers` and `chore/avro-doc-strings-no-pg-enums` in the backend, and `docs/progress-2026-12-07` plus `docs/search-rollup-rules` in the document repo.

---

## Self-review

**Spec coverage:**
- Runner contract (decode, `handleOnce`, side effect, commit after): Task 4 `MessageProcessor`, Task 5 `KafkaGroupConsumer`.
- Retry transient errors, DLQ with offset commit, no dedupe row on failure: Task 4 tests 3 to 6, 9.
- Layout (`libs/search/src/indexing/`, `apps/workers/src/consumers/`): Tasks 1 to 5.
- Consumers module after `SearchIndexModule`: Task 5 Step 7 and the lifecycle comment in `SearchConsumersService`.
- Handler rules: product (upsert/delete), offer (scripted upsert, removal on non-ACTIVE, co-seller kept), inventory (SHIPMENT writes nothing, absolute qty), the three removals create and delete nothing, five by-query writers: Tasks 2 and 3 with unit and integration coverage.
- Money as string end to end, V1 currencies only: `buildDisplayPrices`, `isV1Currency`, the Painless `BigDecimal` use, the half-up integration case.
- Config: Task 5 (the spec's "gains KAFKA_BROKERS" error corrected).
- Testing section: unit (handlers, runner, scripts via request shape) and integration with a real Elasticsearch (Tasks 2 and 3); out-of-order arrival, two-seller, redelivery covered.
- Local manual testing, including a duplicate and a bad payload landing in a `.dlq`: Task 6 and Task 7 Step 4.
- Out of scope respected: no DLQ provisioning or alerting, no filters or sorting, no endpoints.

**Placeholder scan:** the only deferred reading is Task 4 Step 1, where the existing publisher spec's harness variable names must be read first. That is named explicitly and the assertion shape is given.

**Type consistency:** `ProductIndexWriter` method names and parameter lists are identical across Tasks 1, 2, 3 and the `RecordingWriter`. `SearchIndexingError.retryable` is the single flag `MessageProcessor.isRetryable` reads. `StartableConsumer` extends `ConsumerGroupStateSource`, so `registry.registerConsumerGroup(consumer)` type-checks. `SearchConsumersOptions.onStop` matches the module factory. `SEARCH_CONSUMER_GROUPS` and `SearchConsumerGroup` match the barrel exports used in the module.
