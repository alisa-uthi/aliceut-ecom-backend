# apps/workers

One container, one Nest process, hosting the outbox relay, the Kafka consumers and the scheduled jobs. The process also serves HTTP, only for the health endpoint. `src/main.ts` must stay where it is: the Dockerfile runs `dist/apps/workers/apps/workers/src/main.js`.

## Folders under `src/`

| Path | Status | What it holds |
|------|--------|---------------|
| `kafka/` | stable | Shared Kafka plumbing: the `EventPublisher` port, the kafkajs publisher, infrastructure-error classification and retry backoff. |
| `outbox/` | stable | The outbox relay only: relay, its module and ports, Avro serializer, test fakes. |
| `consumers/` | stable | The generic consumer runtime: envelope decoder, dead-letter publisher, message processor, group consumer, generic tokens. |
| `search/` | grows | Everything search-specific: consumer wiring (module, service, tokens), the index bootstrap module and the advisory lock. |
| `schedulers/` | grows | The scheduled jobs. Stable plumbing: `job-registry.ts` (counts jobs, feeds the health probe, boot check on unique names and `hashtext`) and `job-lock.ts` (advisory lock per job). One scheduler file per job: `fx-rate.scheduler.ts` is the first, a thin cron method over `PricingApplicationService.refreshRates()`. |
| `config/` | stable | Environment variable validation. |
| `database/` | stable | The Postgres connection module. |
| `health/` | stable | The health controller. |
| `metrics/` | stable | Prometheus metrics. |
| `workers.module.ts` | stable | The composition root. It imports the Nest modules: `DatabaseModule`, `OutboxRelayModule`, `SearchIndexModule`, `SearchConsumersModule`, `SchedulersModule`, `WorkersMetricsModule`, and `HealthModule.forWorkers()` from `@lib/platform`. `kafka/`, `consumers/` and `config/` are not modules it imports; they are code the modules use. |

The scheduler needs Node 22.12 or newer: `@nestjs/schedule` 12 is ESM-only and is loaded with `require`, which Node supports without a flag from 22.12. The Dockerfile pins exactly 22.12.0, which is the floor.

## Add a new consumer family (for example notifications)

1. Create a sibling folder like `search/` (for example `notifications/`) with its own module, service and tokens file. [search/search-consumers.module.ts](src/search/search-consumers.module.ts) is the template: it builds the decoder, the dead-letter sink, a `MessageProcessor` and a `KafkaGroupConsumer` per group from `consumers/` and `kafka/`, and the family defines its own tokens (see `search/search-consumers.tokens.ts`) for the providers that are its own.
2. Reuse `consumers/` and `kafka/` without editing them.
3. Import the module in `workers.module.ts`, after any module whose `onModuleInit` it depends on (the search consumers come after the index bootstrap for this reason).
