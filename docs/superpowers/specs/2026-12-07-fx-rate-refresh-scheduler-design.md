# FX rate refresh scheduler (#246, BE-US-P-19)

> Update: the job now lives in `apps/pricing/src/schedulers/fx-refresh` and ships as the `pricing-fx-refresh` image, not in `libs/pricing` or `apps/workers`. The text below describes the original design and still says workers in places.

A scheduled job in `apps/workers` refreshes `pricing.fx_rate` from a public rate API and tells the search index
through the transactional outbox. It is also the first scheduled job in the repository, so it brings the scheduler
infrastructure. Source of truth: US-P-19 (`phase-1/requirements/user-stories/platform.md`), ADR-0016 (pair
derivation), ADR-0029 (the lock is not the only guard), `cleanup-jobs.md` (job conventions) and
`kafka-events.md` § 2.20. Where this document differs from them, they win, except for the decisions below that
amend them, which land in the same change (see "Documents that change").

## Scope

- One scheduled job, `refresh-fx-rates`, hourly by default.
- The scheduler infrastructure the next jobs reuse: `@nestjs/schedule`, a job registry the health probe reads,
  an advisory-lock helper.
- A provider port with one adapter for `open.er-api.com`.
- No API change. Readers of `pricing.fx_rate` (effective price, search, cart, checkout) are untouched.
- Out of scope: the workers health status. The `scheduler` probe needs a tick within `WORKERS_SCHEDULER_STALE_MS`
  (180 s); an hourly job cannot satisfy it, so the container stays `unhealthy` until a 60 s job exists (#262).
  This job registers with the probe so the figures are real, and the progress note already records the outcome.

## Decisions made here

1. **Provider is `open.er-api.com`, keyless.** The BRD named `exchangerate.host`, which now sits behind apilayer and
   needs an API key (the old `/latest` URL redirects and the new one answers 401 without a key). Response shape,
   verified live: `{ result: "success", time_last_update_unix, time_next_update_unix, base_code, rates: { THB: 33.99… } }`.
   It updates **once a day**, allows hourly polling, answers HTTP 429 when abused and then blocks the IP for about
   20 minutes, and its terms require attribution on pages that show the rates (a front-end concern, noted for the
   frontend repo). `FX_PROVIDER_URL` stays configurable, so a compatible provider can replace it without code change.
2. **Skip when the provider has nothing new.** The job still runs hourly, but when the response's
   `time_last_update_unix` equals the stored `as_of`, it writes nothing and emits nothing. Without this, 23 of 24
   daily runs would rewrite identical rows and trigger four full by-query passes over the search index for no change.
3. **The Kafka key of `fx_rate.updated` is a deterministic UUID per base currency**, not the currency code. The
   outbox key is always `aggregate_id`, which is a `UUID` column. Each base gets a fixed UUIDv5 of its code in a
   fixed namespace, so per-base ordering and stable partitions hold. `kafka-events.md` § 2.20 says the key is
   `base_currency`; it is amended to say so, with the derivation.
4. **"Raise an alert" means an error log plus a gauge.** On every run, from the stored `as_of` (so it works while
   the provider is down), when `now() - as_of` exceeds `FX_STALE_AFTER_HOURS` the job logs at `error` and the
   gauge `fx_rate_age_seconds` carries the age. No paging system exists in this stack; Grafana can chart and alert
   on the gauge later.
5. **The job's code is in `pricing`; only the cron method is in `workers`.** `PricingApplicationService.refreshRates()`
   (named in `backend-module-architecture.md` and `kafka-events.md` § 2.20) owns fetch, derivation, upsert and
   outbox rows, so only `pricing` writes `pricing.fx_rate`. `apps/workers/src/schedulers/fx-rate.scheduler.ts` is a
   thin cron method that takes the lock and calls it.

## Layout

```
libs/pricing/src/
  domain/
    services/fx-pair-deriver.ts            pure: USD quote to the ordered pairs (ADR-0016)
    ports/fx-rate-provider.port.ts         fetchUsdQuote(): Promise<UsdQuote>
    errors/pricing-errors.ts               + FxProviderError
  application/
    commands/refresh-fx-rates.handler.ts   the run (steps below)
    pricing.application-service.ts         + refreshRates()
  infrastructure/
    provider/open-er-api.provider.ts       the adapter
    persistence/pricing.typeorm-repository.ts   + findAnyFxAsOf, upsertFxRates (one transaction with the outbox rows)
  pricing-jobs.module.ts                   the module workers import: no controller
apps/workers/src/
  schedulers/                              NEW: the first folder of its kind
    scheduler.registry.ts                  counts registered jobs, records ticks, feeds the health probe
    job-lock.ts                            advisory lock helper with the unlock-failure rule
    fx-rate.scheduler.ts                   the cron method
    schedulers.module.ts
```

`libs/pricing/index.ts` exports `PricingJobsModule` and `PricingApplicationService`; nothing else is new at the barrel.

## The run

`refreshRates()` returns an outcome (`UPDATED`, `UNCHANGED`, `PROVIDER_FAILED`); the scheduler logs it.

1. **Lock.** `pg_try_advisory_lock(hashtext('refresh-fx-rates'))` on a dedicated connection. Not acquired: log `warn`
   with `skipped: 'lock_held'` and return. The key `refresh-fx-rates` is already in `job-lock-keys.testing.ts`
   (the existing distinctness spec covers it). The lock is released in a `finally`. If `pg_advisory_unlock` fails,
   the connection is destroyed and not returned to the pool.
2. **Fetch.** One call to `FX_PROVIDER_URL`, timeout `FX_PROVIDER_TIMEOUT_MS`. Any failure (network, timeout, HTTP
   429 or other non-2xx, `result` not `success`, a body that is not the expected shape, a rate that is not a
   positive finite number) becomes `FxProviderError`. The handler catches it, logs at `error`, keeps the stored rates
   untouched (never cleared, never zeroed) and goes to step 5. Rates are parsed from the raw response text into
   decimal strings: a JSON number is never passed through a JS float.
3. **Unchanged?** If the quote's `asOf` equals the stored `as_of` (read from any stored row), the outcome is
   `UNCHANGED`: no write, no event. Go to step 5.
4. **Derive and write.** `FxPairDeriver` produces every ordered pair `(B, Q)` of the V1 seller currencies with
   `B != Q` (twelve): `USD to Q` is the provider's rate, `B to USD` is `1 / (USD to B)`, `B to Q` is
   `(USD to Q) / (USD to B)`, computed in `decimal.js` from the unrounded provider strings and rounded once to
   8 fractional digits, half-up (ADR-0008). A currency the provider omits is skipped with every pair involving it;
   its stored rows are left as they are and go stale normally. One transaction then upserts the pairs
   (`INSERT ... ON CONFLICT (base_currency_code, quote_currency_code) DO UPDATE SET rate, as_of, provider, updated_at`;
   `created_at` is never updated) and appends one `fx_rate.updated` outbox row per base that has at least one
   quote. A base with no derived quote emits nothing. A failure rolls back all of it.
5. **Staleness.** Read the oldest stored `as_of`. If `now() - as_of` exceeds `FX_STALE_AFTER_HOURS`, log at `error`
   (`job`, `correlationId`, `ageHours`, `staleAfterHours`) and set the gauge. Set the gauge every run, stale or not.
6. **Log the outcome** per `cleanup-jobs.md` Observability: each run gets a UUIDv7 correlation id placed in
   `AsyncLocalStorage`, so the log lines and the outbox rows carry it. `info` for UPDATED and UNCHANGED (with
   `pairs`, `durationMs`), `warn` for lock held, `error` for a provider failure or a stale rate.

A provider failure is not an exception out of the job: it is logged and the job ends normally, so `@nestjs/schedule`
never sees an unhandled rejection. A database failure is an exception: it is logged at `error` and rethrown inside
the scheduler wrapper's own try/catch, which logs it and swallows it so the next tick still fires.

## The event

One `fx_rate.updated` per base currency, using the existing Avro schema unchanged
(`{ base_currency, rates: [{ currency_code, rate, as_of }] }`, `rate` a decimal string with 8 fractional digits,
`as_of` ISO-8601 UTC with milliseconds). `DomainEvent` fields: `aggregateType: 'fx_rate'`, `aggregateId` the base's
UUIDv5, `topic` and `eventType: 'fx_rate.updated'`, `eventVersion: 1`. The UUIDv5 namespace is a constant UUID
defined once in `libs/pricing` and recorded in the amended `kafka-events.md`; the code never reads it from config.

## Scheduler infrastructure

- `@nestjs/schedule` pinned to `12.0.4` (an official NestJS package, 24 days old at the time of writing, no install
  scripts, one dependency `cron`). `ScheduleModule.forRoot()` is imported in `SchedulersModule`.
- `SchedulerRegistry` (ours, separate from the library's class of the same name: named `JobRegistry` to avoid the
  clash) implements the existing `SchedulerStateSource`: `registeredJobs()` returns the count of registered jobs and
  `lastTickAt()` the most recent tick across jobs. The job wrapper calls `recordTick(jobName)` at the start of every
  run. It registers itself with `WorkerStateRegistry.registerScheduler()` at boot.
- A boot assertion (cleanup-jobs.md: "the scheduler registry asserts at boot that every job name is unique and that
  the hashtext values are distinct") is implemented in the registry: duplicate names or colliding `hashtext` values
  fail start-up. `hashtext` is a Postgres function, so the registry checks distinctness by asking Postgres
  (`SELECT hashtext($1)` per name) once at boot, not by copying the algorithm.
- `JobLock.run(name, work)` returns `{ acquired: false }` or `{ acquired: true, result }`.

## Configuration

Workers env, with defaults: `FX_RATE_REFRESH_CRON` (`0 * * * *`, UTC), `FX_PROVIDER_URL`
(`https://open.er-api.com/v6/latest/USD`), `FX_PROVIDER_TIMEOUT_MS` (`10000`), `FX_STALE_AFTER_HOURS`
(`24`, a whole number of hours, same as the API's schema). `docker-compose.yml` already passes the first two to
workers and `FX_STALE_AFTER_HOURS` to the API; the workers service gets `FX_STALE_AFTER_HOURS` and
`FX_PROVIDER_TIMEOUT_MS`, and the default `FX_PROVIDER_URL` changes. Both `.env.example` files and the env spec follow.
The cron string is validated at boot (an invalid expression fails start-up with a message naming the variable).

## Testing

- Unit, `FxPairDeriver`: all twelve pairs from a known quote with exact 8-dp expected strings; the half-up edge
  (a value whose 9th digit is 5); inverse consistency (`A to B` times `B to A` equals 1 within 8-dp rounding);
  a missing currency skips exactly the pairs that involve it; a zero or negative rate is rejected.
- Unit, provider adapter (a fake `HttpService`): the real response shape; `result: "error"`; HTTP 429; non-JSON; a
  missing `rates`; a rate that would lose precision as a JS float (for example `0.1234567891`) is kept as the exact string.
- Unit, handler (fakes): provider failure keeps rates and still runs the staleness check; unchanged `asOf` writes
  nothing; four events with the right UUIDs and payloads; a currency missing from the quote drops its base's event;
  staleness logs and sets the gauge; a stale check does not need the provider.
- Unit, scheduler: lock held skips; unlock failure destroys the connection; a thrown error is logged and swallowed;
  the tick is recorded.
- Integration (testcontainers Postgres, real migrations): one run writes twelve rows and four outbox rows
  atomically; a forced failure after the upserts rolls both back; a second run with the same `asOf` writes nothing;
  a run with a newer `asOf` updates `as_of` and `updated_at` but not `created_at`; two concurrent runs, one holding
  the lock, produce one write.
- The workers e2e spec keeps passing (the scheduler is stubbed there as the consumers are, so no timers run).

## Documents that change (docs repo, one PR, merged after the backend PR)

- ADR-0038 recording decisions 1 to 4 and the UUID key.
- `kafka-events.md` § 2.20: the partition key row (UUIDv5 of the base currency, with the namespace) and the producer
  row.
- `BRD.md` § 12 Decision 5 and `BRD.md` risk row, `platform.md` US-P-19, `architecture-overview.md` line 166: the
  provider, the daily provider update and the skip-when-unchanged behaviour.
- `docker-compose-topology.md`: the default `FX_PROVIDER_URL` and the two new env vars.
- `PROGRESS.md`: the entry for the day.

## Known limits

- Rates change once a day at the provider, so display prices lag the real market by up to a day; the spec already
  calls the rates display-only and indicative, and order amounts are snapshotted at capture.
- The workers container stays `unhealthy` until a 60 s job exists (#262): this job ticks hourly and the probe wants a
  tick within 180 s.
- The provider's attribution requirement applies to the UI that shows converted amounts; it is not built here.
- A provider that moves or starts requiring a key makes the job log errors and the rates go stale after 24 hours;
  the gauge and log show it, and switching is an env change if the replacement is compatible.
