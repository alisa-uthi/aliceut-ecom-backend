# apps/workers

One container, one Nest process, hosting the search Kafka consumers (the outbox relay is its own app, `apps/outbox-relay`; the consumers move to their own app in a later PR). The process also serves HTTP, only for the health endpoint. `src/main.ts` must stay where it is: the Dockerfile runs `dist/apps/workers/apps/workers/src/main.js`.

## Folders under `src/`

| Path | Status | What it holds |
|------|--------|---------------|
| `consumers/` | stable | The generic consumer runtime: envelope decoder, dead-letter publisher, message processor, group consumer, generic tokens. |
| `search/` | grows | Everything search-specific: consumer wiring (module, service, tokens), the index bootstrap module and the advisory lock. |
| `config/` | stable | Environment variable validation. |
| `database/` | stable | The Postgres connection module. |
| `health/` | stable | The health controller. |
| `metrics/` | stable | Prometheus metrics. |
| `workers.module.ts` | stable | The composition root. It imports the Nest modules: `DatabaseModule`, `SearchIndexModule`, `SearchConsumersModule`, `WorkersMetricsModule`, and `HealthModule.forWorkers()` from `@lib/platform`. `consumers/` and `config/` are not modules it imports; they are code the modules use. |

Scheduled jobs no longer run here: the FX refresh is the `pricing-fx-refresh` image (`apps/pricing/src/schedulers/fx-refresh`). Workers therefore reports no `scheduler` health check.

## Add a new consumer family (for example notifications)

1. Create a sibling folder like `search/` (for example `notifications/`) with its own module, service and tokens file. [search/search-consumers.module.ts](src/search/search-consumers.module.ts) is the template: it builds the decoder, the dead-letter sink, a `MessageProcessor` and a `KafkaGroupConsumer` per group from `consumers/`, and the family defines its own tokens (see `search/search-consumers.tokens.ts`) for the providers that are its own.
2. Reuse `consumers/` without editing it.
3. Import the module in `workers.module.ts`, after any module whose `onModuleInit` it depends on (the search consumers come after the index bootstrap for this reason).
