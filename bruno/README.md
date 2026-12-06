# Bruno collection

API requests for manual testing, with assertions so a run is also a check. Open the `bruno/` folder in Bruno (**Open Collection**) and pick the **local** environment.

## What you need running

1. Local Postgres from `docker-compose.yml` with the migrations applied: `npm run migration:run` (set `DATABASE_URL`, or create `apps/api/.env` from `apps/api/.env.example`).
2. The API: `npx nx run api:serve`. The collection targets **`http://localhost:3001`**, so set `PORT=3001` in `apps/api/.env`. Compose's `aliceut_api` container uses 3000 and runs whatever image was last built, so it will not have a newly added route until it is rebuilt. Change `baseUrl` in `environments/local.bru` to point at it instead.
3. The sandbox rows below.

## Sandbox data

The `Pricing` requests name fixed offer ids (`019b1000-…`), set in `environments/local.bru`. They are test rows in the local database only, never in a migration or seed:

| Offer | Priced in | Scenario |
|---|---|---|
| `…0301` | USD | LIST 99.99 |
| `…0302` | USD | LIST 119.99 with a live SALE 89.99 |
| `…0303` | USD | LIST 50.00, SALE 25.00 that starts next year |
| `…0304` | JPY | LIST 1000 (zero-decimal currency) |
| `…0305` | SGD | LIST 10.00, and no SGD to THB rate |
| `…0306` | USD | INACTIVE offer with a LIST price |
| `…0307` | USD | no price at all |
| `…0308` | USD | live SALE only, no LIST |
| `…0309` | THB | LIST 350.00, and a THB to SGD rate that is 3 days old (stale) |

FX rates: `USD→THB 34.4`, `USD→JPY 150.12345678`, `THB→USD`, and the stale `THB→SGD`. The rates carry timestamps, so the stale one stays stale but the fresh ones age: after 24 hours `04` and `05` will report `fxStale: true` and fail their assertions. Refresh them with `UPDATE pricing.fx_rate SET as_of = now() WHERE provider = 'sandbox' AND NOT (base_currency_code = 'THB' AND quote_currency_code = 'SGD');` (the THB to SGD row must stay old).

## Notes

- Money is a string on the wire, so numeric assertions are quoted (`eq "99.99"`). A bare `99.99` is parsed as a number and would fail even though the API is right.
- The SALE in `02` runs for 30 days from when the rows were created.
- Run from the CLI: `npx @usebruno/cli run --env local` inside `bruno/`.
