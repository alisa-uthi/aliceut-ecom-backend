# apps/outbox-relay

The one outbox relay for every domain: it reads `platform.outbox_event` rows (all domains, unfiltered), serialises them with Avro through the Schema Registry and publishes them to Kafka. It holds a Postgres advisory lock, so a second replica only idles. It is NOT one relay per domain.

One image (`outbox-relay`), one Nest process on port 3003 (`PORT_OUTBOX_RELAY`). The process serves HTTP only for `GET /api/v1/health` and the Prometheus route.

| Path | What it holds |
|------|---------------|
| `src/main.ts` | Entry: `bootstrapEntry(OutboxRelayAppModule, ...)`. |
| `src/outbox-relay.module.ts` | Root module: config, logger, `HealthModule.forRelay()`, the DataSource, `OutboxRelayModule` from `@lib/platform/relay`, metrics. |
| `src/config/` | Env schema: only what the relay reads, plus the cross-field rules (retry base vs max, DB idle-in-transaction limit vs the longest relay pass). |
| `src/database/` | The DataSource (`applicationName` `aliceut-outbox-relay`). |
| `src/health/` | `GET /api/v1/health`: Postgres, Kafka and Schema Registry (fatal) plus the relay's lock and backlog (non-fatal). |
| `src/metrics/` | The four `aliceut_outbox_*` gauges. |

The relay code itself (`OutboxRelay`, the store, the Avro serializer and the Kafka publisher) lives in `libs/platform` and is imported through `@lib/platform/relay`. `apps/workers` no longer hosts a relay.
