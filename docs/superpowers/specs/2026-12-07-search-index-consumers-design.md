# Search index projection consumers (#245, BE-US-P-11)

Twelve Kafka consumer groups keep the Elasticsearch `products` index current from domain events. Source of truth:
`api-design/search.md` (Document composition, write mechanisms) and `consumer-field-matrix.md` section 3 in the
document repo. This spec records only the decisions this change makes; where it disagrees with those documents, they win.

## Scope

- One PR closes #245: the consumer runtime and all twelve groups.
- A minimal DLQ: a failed message goes to `<group>.dlq` and the offset is committed. Topic provisioning, alerting and
  replay stay in #235.
- No API change. Nothing writes events yet from the catalog or seller write paths, so local testing seeds the outbox.

## Approach

One generic runner plus twelve declarative handlers.

### Layout

| Path | Role |
|------|------|
| `libs/search/src/indexing/product-index-writer.ts` | Port: `upsertProduct`, `deleteProduct`, `mergeOffer`, `removeOffer`, `setAvailability`, `setSellerActive`, `renameSeller`, `applyFxRates` |
| `libs/search/src/indexing/http-product-index-writer.ts` | Plain-HTTP adapter (same style as `HttpIndexAdmin`) |
| `libs/search/src/indexing/painless/` | Update scripts; the rollup recompute is written once and shared |
| `libs/search/src/indexing/handlers/` | Twelve pure functions: payload in, writer call out. No Kafka, no Nest |
| `apps/workers/src/consumers/` | Runner, DLQ publisher, `search-consumers.module.ts` |

The consumers module is imported after `SearchIndexModule`, so the index exists before any group subscribes.

### Runner contract (kafka-events.md section 4)

1. Decode Avro through the Schema Registry.
2. `handleOnce(store, group, event_id, sideEffect)` dedupes on `platform.processed_event`.
3. Side effect: the handler's writer call.
4. Commit the offset after the side effect.

Failure: retry transient Elasticsearch errors with the existing backoff helper; when retries run out, or the error is
not retryable, publish the original bytes to `<group>.dlq` and commit the offset. A failure never writes a
`processed_event` row, so a replay is not skipped.

### Handler rules

- Inputs are the event payload and the document being updated. No Postgres reads, no enrichment calls.
- `product.changed`: `REMOVED` deletes the document; otherwise `doc_as_upsert` of the product-owned fields only.
- `offer.changed`: scripted upsert of that one `offers[]` entry when the offer is `ACTIVE`, entry removal otherwise;
  rollups recomputed from the merged array. A co-seller's entry is never dropped.
- `inventory.changed`: `change_reason = SHIPMENT` writes nothing; otherwise the absolute `available_qty`.
  `inventory.reservation_expired` writes the absolute `available_qty`.
- `listing.flagged` keeps the entry with `status = FLAGGED`; `moderation.listing.removed` and `listing.soft_deleted`
  remove the entry. All three recompute rollups. They create no document and delete none. A missing document or entry is a no-op.
- `seller.suspended`, `seller.reinstated`, `seller.suspension_expired`, `seller.profile_changed`, `fx_rate.updated`:
  scripted `_update_by_query`. They cannot create a document.
- Money stays a string end to end. `display_prices` keys are the four V1 currencies.

### Configuration

`KAFKA_BROKERS` and `SCHEMA_REGISTRY_URL` are already required by the workers env schema. This change adds
`SEARCH_CONSUMER_RETRY_BASE_MS`, `SEARCH_CONSUMER_RETRY_MAX_MS`, `SEARCH_CONSUMER_RETRY_WINDOW_MS` and
`SEARCH_CONSUMER_SESSION_TIMEOUT_MS`, validated in `env.validation.ts`.

## Testing

- Unit: each handler against a fake writer; the runner (dedupe, retry, DLQ, no dedupe row on failure); script
  contents.
- Integration (testcontainers, real Elasticsearch): the document after each event; out-of-order arrival (offer before
  product); a two-seller product; redelivery of every event.
- No Bruno change: no endpoint changes.

## Local manual testing

`npm run search:seed-events` inserts fixture rows into `platform.outbox_event` for a chosen scenario. The running
relay publishes them to Kafka, the consumers apply them, and the result is visible in Elasticvue and through the
existing `Search Product` Bruno request. The scenarios cover product, offer, inventory, suspension, removal and FX,
plus a duplicate row to show the dedupe, and one deliberately bad payload to land in a `.dlq` topic. The README gets a
short walkthrough.

## Out of scope

DLQ provisioning, alerting and replay (#235); search filters and sorting (#242, #243); product detail endpoints
(#244); the FX refresh scheduler (#246).
