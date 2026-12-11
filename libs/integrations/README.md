# libs/integrations

Adapters to external systems. Import only `@lib/integrations/<provider>` (the provider's `index.ts`); `_http/` is internal. This lib may import `libs/shared` and `libs/contracts` only.

| Provider | What it is | Used by | Options / env |
|----------|-----------|---------|---------------|
| `open-er-api` | open.er-api.com USD rates, implements `FxRateProvider` from `libs/contracts` | `apps/pricing` fx-refresh | `OPEN_ER_API_OPTIONS` token (base URL, timeout), bound by the host app |
| `elasticsearch` | Generic Elasticsearch HTTP transport and index admin (no product logic) | `apps/search` (product writer, product search client, index admin) | `ELASTICSEARCH_NODE`, timeout passed to the constructor |
| `minio` | MinIO object storage over the S3 API (`@aws-sdk/client-s3` + `s3-request-presigner`), implements `ObjectStorage` from `libs/contracts`. Two clients: in-network for put/get/delete/stat, public-endpoint for local presigning (pinned region). Key helpers and TTL policy live in `libs/contracts` | none yet (no domain consumer is wired) | `MINIO_OPTIONS` token via `MinioModule.register(minioOptionsFromEnv(env))`; `MINIO_ENDPOINT`, `MINIO_PUBLIC_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_REGION`, `MINIO_*_BUCKET`, `LOGO_URL_TTL_SECONDS`; `MINIO_PUBLIC_ENDPOINT` has no default in `minioOptionsFromEnv` |
