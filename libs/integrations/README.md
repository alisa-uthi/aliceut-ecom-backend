# libs/integrations

Adapters to external systems. Import only `@lib/integrations/<provider>` (the provider's `index.ts`); `_http/` is internal. This lib may import `libs/shared` and `libs/contracts` only.

| Provider | What it is | Used by | Options / env |
|----------|-----------|---------|---------------|
| `open-er-api` | open.er-api.com USD rates, implements `FxRateProvider` from `libs/contracts` | `apps/pricing` fx-refresh | `OPEN_ER_API_OPTIONS` token (base URL, timeout), bound by the host app |
| `elasticsearch` | Generic Elasticsearch HTTP transport and index admin (no product logic) | `apps/search` (product writer, product search client, index admin) | `ELASTICSEARCH_NODE`, timeout passed to the constructor |
