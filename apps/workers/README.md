# apps/workers

One container, one Nest process, hosting the outbox relay and the Kafka consumers. No scheduled jobs exist yet (there is no `schedulers/` folder). The process also serves HTTP, only for the health endpoint. `src/main.ts` must stay where it is: the Dockerfile runs `dist/apps/workers/apps/workers/src/main.js`.

## Folders under `src/`

| Path | Status | What it holds |
|------|--------|---------------|
| `kafka/` | stable | Shared Kafka plumbing: the `EventPublisher` port, the kafkajs publisher, infrastructure-error classification and retry backoff. |
| `outbox/` | stable | The outbox relay only: relay, its module and ports, Avro serializer, test fakes. |
| `consumers/` | stable | The generic consumer runtime: envelope decoder, dead-letter publisher, message processor, group consumer, generic tokens. |
| `search/` | grows | Everything search-specific: consumer wiring (module, service, tokens), the index bootstrap module and the advisory lock. |
| `config/` | stable | Environment variable validation. |
| `database/` | stable | The Postgres connection module. |
| `health/` | stable | The health controller. |
| `metrics/` | stable | Prometheus metrics. |
| `workers.module.ts` | stable | The composition root: imports every module above. |

## Add a new consumer family (for example notifications)

1. Create a sibling folder like `search/` (for example `notifications/`) with its own module, service and tokens file.
2. Reuse `consumers/` and `kafka/` without editing them.
3. Import the module in `workers.module.ts`, after any module whose `onModuleInit` it depends on (the search consumers come after the index bootstrap for this reason).
