# TEMPORARY mock trace API

**This folder is temporary. Delete it when you are done tracing.** It exists only to produce a
realistic, end-to-end log trail (the inbound call, domain lines, and each outgoing call) that you
can follow by one correlation id in Grafana Loki. It has no database, no auth and hardcoded data.

## What it is

`apps/api/src/mock/` holds one Nest module (`MockModule`), a controller, a service and a few
hardcoded records. The service makes real outbound calls to
`https://jsonplaceholder.typicode.com` through `HttpLoggingModule`, so every call is logged with
`direction: "outgoing"` and carries `X-Correlation-ID`.

Routes (all public, all under `/api/v1`):

| Route | What it does |
|---|---|
| `GET /mock/posts` | Hardcoded posts plus `GET /posts?_limit=3` downstream |
| `GET /mock/posts/:id` | `GET /posts/:id` then `GET /users/:userId` downstream, merged with hardcoded data |
| `POST /mock/orders` | Body `{ postId, quantity, password? }`. Pretend payment `POST /posts` downstream, then a domain line with `context { orderId, totalAmount, currency }`. Money is a string |
| `GET /mock/fail` | Downstream 404 turned into a 502 through the standard filter |
| `GET /mock/boom` | Throws an unexpected error: the 500 path |

## Run it against the docker infra

The api validates its environment strictly, so it needs the full set of variables. The checked-in
`apps/api/.env.example` already matches the published ports and dev credentials of
`docker-compose.yml`.

```bash
cd aliceut-ecom-backend
cp apps/api/.env.example apps/api/.env        # first time only
docker compose up -d                           # the whole stack, including loki, alloy, grafana
```

The compose `api` container serves this module at `http://localhost:3000` and Alloy ships its logs
to Loki. If you run the api from source instead (`npm run dev:api`), its logs go to your terminal
and **not** to Loki, because Alloy only tails containers. For the Loki trace, use the container.

> The container needs outbound internet to reach `jsonplaceholder.typicode.com`.

## Call it

Use a fixed UUID as the correlation id so you can find the trace. Any UUID works; other values are
replaced by a freshly minted one.

```bash
CID=019268ab-0000-7000-8000-00000000c0de

curl -s -H "X-Correlation-ID: $CID" http://localhost:3000/api/v1/mock/posts
curl -s -H "X-Correlation-ID: $CID" http://localhost:3000/api/v1/mock/posts/2
curl -s -H "X-Correlation-ID: $CID" -H "Content-Type: application/json" \
  -d '{"postId":1,"quantity":2,"password":"hunter2"}' http://localhost:3000/api/v1/mock/orders
curl -s -H "X-Correlation-ID: $CID" http://localhost:3000/api/v1/mock/fail
curl -s -H "X-Correlation-ID: $CID" http://localhost:3000/api/v1/mock/boom
```

The response echoes `X-Correlation-ID` (add `-i` to see it). `hunter2` must not appear in any log
line: it is masked as `[Redacted]`.

## See the whole trace in Loki

Open Grafana at <http://localhost:3200>, go to **Explore**, pick the **Loki** datasource. The
`correlationId` is structured metadata, not an indexed label, so filter it in the line.

**One line per HTTP call** (ADR-0032), written when the call finishes: `Incoming request` for the
call you make to the api, `Outgoing request` for each call the api makes downstream. A call that
fails (status 400 or above, or no response) is `Incoming request failed` or `Outgoing request
failed`. Every call line carries `direction`, `method`, `url`, `status`, `durationMs`, `requestBody`
and `responseBody`. The old `Response`, `Outgoing response` and `request completed` lines no longer
exist.

Everything for one request, in time order:

```logql
{service="aliceut-api"} | json | correlationId = "019268ab-0000-7000-8000-00000000c0de"
```

Only the call lines, both directions (one row per call):

```logql
{service="aliceut-api"} | json | correlationId = "019268ab-0000-7000-8000-00000000c0de" | message =~ "(Incoming|Outgoing) request.*"
```

Only the inbound call, or only the downstream hops:

```logql
{service="aliceut-api"} | json | correlationId = "019268ab-0000-7000-8000-00000000c0de" | message =~ "Incoming request.*"
{service="aliceut-api"} | json | correlationId = "019268ab-0000-7000-8000-00000000c0de" | direction = "outgoing"
```

Only failed calls (warn for 4xx, error for 5xx or no response), with the reason under `context`:

```logql
{service="aliceut-api"} | json | correlationId = "019268ab-0000-7000-8000-00000000c0de" | message =~ ".* request failed" | line_format "{{.direction}} {{.method}} {{.url}} {{.status}} {{.context_error}}"
```

Slow calls (over 500 ms), as a table of calls:

```logql
{service="aliceut-api"} | json | direction != "" | durationMs > 500 | line_format "{{.direction}} {{.method}} {{.url}} {{.status}} {{.durationMs}}ms"
```

Only the domain lines (nested under `context`):

```logql
{service="aliceut-api"} | json | correlationId = "019268ab-0000-7000-8000-00000000c0de" | context_orderId != ""
```

The operator line for a 5xx (the stack, rate limited, separate from the call line):

```logql
{service="aliceut-api", level="error"} | json | correlationId = "019268ab-0000-7000-8000-00000000c0de" | message = "Server error"
```

What a `POST /mock/orders` trace looks like. The inbound call line is written when the response
finishes, so it comes last; read by `timestamp`:

1. `Placing mock order` (domain, `context.postId`, `context.quantity`)
2. `Outgoing request` (`direction: outgoing`, `method: POST`, `status: 201`, `durationMs`, sanitised `requestBody` and `responseBody`)
3. `Mock order placed` (domain, `context.orderId`, `context.totalAmount: "399.98"`, `context.currency`)
4. `Incoming request` (`direction: incoming`, `status: 201`, `durationMs`, `requestBody` with `password` masked, `responseBody`)

`GET /mock/fail` shows the failure shape: an `Outgoing request failed` at `warn` (`status: 404`,
`context.error`, `context.code`) followed by an `Incoming request failed` at `error` (`status: 502`).
`GET /mock/boom` writes an `Incoming request failed` at `error` (`status: 500`) plus one separate
`Server error` line with the stack.

If a `{service="aliceut-api"}` query returns nothing, check the stream selector first:
`{compose_service="api"}` is the other label Alloy sets.

## To remove

Delete `apps/api/src/mock/` and the one import line (and its `MockModule` entry) marked
`TEMPORARY mock-trace` in `apps/api/src/app.module.ts`. Nothing else references this folder.
