# apps/search

The search domain app. It owns no Postgres table: it keeps an Elasticsearch `products` index up to date from Kafka events (twelve consumer groups, each its own process and image) and serves `GET /search/products` from it (the `http/` module, mounted by `apps/api`). The index is written only by the consumers, never synchronously from an API handler.

`apps/api` imports only `@search/http` (`SearchHttpModule.register({ displayRates })`, wired with the pricing display-rate token from `libs/contracts`). Nothing else from this app is imported by another app; ESLint enforces it.

## Folders under `src/`

| Folder | What it holds |
|--------|---------------|
| `http/` | The read side: `search/` (controller, DTOs, query builder, search service, Elasticsearch search client), `search-http.module.ts` and the `index.ts` barrel. No `main.ts`: `apps/api` mounts it. |
| `consumers/<topic>/` | One folder per consumer group: `main.ts` (the image entry), `<topic>.module.ts` (a `build...ConsumerModule` function that calls `SearchConsumerModule.register(group)`; it loads and validates the environment, so it runs at start-up, not at import), `<topic>.group.ts` (group id, topic, handler) and the handler with its spec. |
| `consumers/shared/` | Helpers every consumer entry uses: `defineSearchConsumer`, `SearchConsumerModule.register` (env, health, Postgres, index bootstrap, the Kafka group consumer, the gauge), `runSearchConsumer` (start jitter), and a handler shared by two groups (`listing-removal.ts`). |
| `index/` | The `products` index definition (mapping), the start-up bootstrap with its drift check, the mapping diff, the index admin client, the advisory lock and `SearchIndexModule`. |
| `writer/` | The write engine: the `ProductIndexWriter` port, the HTTP adapter, painless scripts, the Elasticsearch HTTP helper, the indexing error and `SearchWriterModule`. |
| `config/` | The environment schema every consumer entry shares (only the default `SERVICE_NAME` differs). |
| `database/`, `health/` | The Postgres DataSource module and the health controller of a consumer process. |
| `testing/` | Test support: a recording fake writer, event fixtures, and `SEARCH_CONSUMER_GROUPS` (a test-only list of every group). |

The generic consumer runtime (envelope decoder, dedupe, retry, dead-letter, the kafkajs group consumer, restart-on-failure) is `@lib/platform/consumer`, not search code.

## How a consumer process runs

Each `consumers/<topic>/main.ts` boots one process: its own env (`PORT_SEARCH_CONSUMER`, `SERVICE_NAME` default `aliceut-search-<topic>`), a small DB pool, `/api/v1/health` (Postgres, Kafka, Schema Registry and Elasticsearch fatal, plus the consumer's partition assignment) and `/metrics` (`aliceut_consumer_assigned_partitions`). Before its consumer starts, every process runs `ProductsIndexBootstrap` in `onModuleInit`: it creates or verifies the index under a Postgres advisory lock, so twelve simultaneous starts are safe, and a failure (Elasticsearch down, mapping drift) stops the process.

Image names follow `search-<topic>-consumer`; compose services use the same names and sit behind the `search` profile (`docker compose --profile search up -d`). Each process sleeps a random 0-3 s before it starts, so twelve do not hit Postgres and Elasticsearch together; waiters for the bootstrap lock poll `pg_try_advisory_lock` for up to 120 s instead of blocking.

## Where to add

- New consumer group, in this order. Two steps are easy to forget, and `consumers/search-consumer-groups.spec.ts` fails if you do:
  1. The event needs an Avro schema in `libs/contracts/avro/<topic>.avsc` (regenerate `event-payloads.generated.ts`, see `npm run avro:types`).
  2. Create `consumers/<topic>/` (kebab-case, equal to the group name without `search.`): the handler `<topic>.handler.ts` + spec (reuse an existing `ProductIndexWriter` method when you can), `<topic>.group.ts` with one `defineSearchConsumer(...)` call, `<topic>.module.ts` with `SearchConsumerModule.register(group)`, and a ten-line `main.ts` (copy a sibling).
  3. Add the group to `SEARCH_CONSUMER_GROUPS` in `testing/search-consumer-groups.testing.ts` and the row to `EXPECTED` in `consumers/search-consumer-groups.spec.ts`.
  4. Add the group and its topic to `docker/kafka/create-topics.sh` (the spec checks it).
  5. Add a compose service (copy one `search-*-consumer` service, change `ENTRY_IMAGE`, `SERVICE_NAME`, `image`, `container_name`) and a Prometheus scrape job in `docker/prometheus/prometheus.yml`, and add its `aliceut-search-<topic>` name to the `service` variable of the Grafana logs dashboard. The CI image matrix is generated from the file tree; nothing to do there.
  6. Add the row to `consumer-field-matrix.md` section 3 in the docs repo (the spec compares it when the sibling checkout is present).
  - New kind of index write: also add the method to `ProductIndexWriter`, implement it in `writer/http-product-index-writer.ts` (`writer/painless.ts` for scripted updates), and record it in `testing/fake-writer.testing.ts`. Guard any field that has several writers with the event's `occurredAt` (ADR 0036).
  - A handler throws `SearchIndexingError` with `retryable` set deliberately: true retries in place, false dead-letters.
- New search filter or sort: `http/search/` (the DTO in `http/search/dto/`, the clause in `product-search.query.ts`).
- Index mapping: `index/products-index.mapping.ts`. A mapping change makes an existing local index fail the start-up drift check, so delete the local index once after changing it (see `docs/local-search-indexing.md`).
