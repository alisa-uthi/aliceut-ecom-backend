# libs/search

Tier 3 module (read model). It owns no domain entities: it keeps an Elasticsearch `products` index up to date from Kafka events and serves `GET /search/products` from it. The index is written only by the consumers hosted in `apps/workers`, never synchronously from an API handler.

Other modules import only the public barrel, [index.ts](index.ts). Nothing under `src/` is imported directly.

## Folders under `src/`

| Folder | Status | What it holds |
|--------|--------|---------------|
| `query/` | grows | The read side: `http/` controller and DTOs, the query builder, the search service and the Elasticsearch search client. |
| `products-index/` | stable | The index definition (mapping), the start-up bootstrap with its drift check, the mapping diff and the index admin client. |
| `indexing/writer/` | stable | The write engine: the `ProductIndexWriter` port, the HTTP adapter, painless scripts, the Elasticsearch HTTP helper and the indexing error. |
| `indexing/handlers/` | grows | One file per event family: pure functions that turn a decoded event into writer calls. |
| `indexing/testing/` | stable | Test support: a recording fake writer and event fixtures. |
| `indexing/` (root) | grows | `search-consumer-groups.ts`, the registry of consumer groups, plus its specs. |
| `search.module.ts` | stable | The Nest module wiring the read side. |

## Where to add

- New consumer group: follow the checklist in the doc comment on `SEARCH_CONSUMER_GROUPS` in [search-consumer-groups.ts](src/indexing/search-consumer-groups.ts), and add its handler under `indexing/handlers/`. Two steps are easy to forget, and `indexing/search-consumer-groups.spec.ts` fails if you do: the group and its topic must be in `docker/kafka/create-topics.sh`, and the topic needs an `.avsc` in `libs/contracts/avro/`. The same spec also compares the list with `consumer-field-matrix.md` section 3, but only when the sibling `aliceut-ecom-document` checkout is present, so CI skips that part.
- New search filter or sort: `query/` (the DTO in `query/http/dto/`, the clause in `product-search.query.ts`).
- New kind of index write: `indexing/writer/` (extend the `ProductIndexWriter` port and its HTTP adapter).
- Index mapping: `products-index/products-index.mapping.ts`. A mapping change makes an existing local index fail the start-up drift check, so delete the local index once after changing it.
