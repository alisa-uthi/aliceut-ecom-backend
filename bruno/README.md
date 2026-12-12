# Bruno collection

API requests for manual testing, with assertions so a run is also a check. Open the `bruno/` folder in Bruno (**Open Collection**) and pick the **local** environment.

## Layout: one request per endpoint

Each endpoint is **one** `.bru` request. Its default case carries the assertions that `bru run` checks, and every other case is a **saved example** under it (the request's Examples list in Bruno): the request URL, the real response that came back, and a note on what it shows. To try a case, open its example, or change the path and query values on the request.

| Endpoint | Request | Examples |
|---|---|---|
| `GET /health` | `Platform/01-health.bru` | none yet |
| `GET /pricing/offers/:offerId/effective-price` | `Pricing/effective-price.bru` | 16: LIST, live and future SALE, FX (fresh, zero-decimal, none, stale), 400, 404, 422 |
| `GET /catalog/categories`, `GET /catalog/categories/:categoryId` | `Catalog/List categories.bru`, `Catalog/Get category.bru` | none yet |
| `GET /catalog/products/:productId`, `GET /catalog/products/:productId/offers` | `Catalog/Get product detail.bru`, `Catalog/Get product offers.bru` | none yet. Needs the catalog sandbox rows below |
| `POST /auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/logout-all` | `Identity/Login buyer.bru`, `Login wrong portal.bru`, `Login wrong password.bru`, `Refresh.bru`, `Logout.bru`, `Logout all.bru` | none yet. Run `npm run seed:dev` first; run them in order (Login stores `accessToken` and `refreshToken` in the environment) |
| `GET /cart`, `POST /cart/items`, `PATCH /cart/items/:cartItemId`, `DELETE /cart/items/:cartItemId`, `DELETE /cart`, `POST /cart/merge` | `Cart/Get cart.bru`, `Add item.bru`, `Update item quantity.bru`, `Remove item.bru`, `Clear cart.bru`, `Merge guest cart.bru` | none yet. Run `Identity/Login buyer.bru` first (the BUYER access token); `Add item` uses the `offerListUsd` sandbox offer and stores `cartItemId` for the next two requests |
| `GET`/`PATCH /profile/me`, `POST /profile/me/logo`, `GET`/`POST /profile/addresses`, `PATCH`/`DELETE /profile/addresses/:addressId`, `PATCH /profile/addresses/:addressId/default` | `Identity/Get profile.bru`, `Update profile.bru`, `Upload business logo.bru`, `List addresses.bru`, `Create address.bru`, `Update address.bru`, `Set default address.bru`, `Delete address.bru` | none yet. Run `Identity/Login buyer.bru` first; `Create address` returns the id to put in `addressId`; the logo upload needs a B2B account and `logoFile` set to a local image path |
| `GET /search/products` | `Search/Search Product.bru` | none yet. Run `Search/Load test product document to ElasticSearch.bru` first: search reads the `products` index, which nothing fills yet |

A new endpoint gets one new request file with its examples. Do not add one file per scenario.

## What you need running

1. Local Postgres from `docker-compose.yml` with the migrations applied: `npm run migration:run` (set `DATABASE_URL`, or create `apps/api/.env` from `apps/api/.env.example`).
2. The API, as the compose container: `docker compose up -d --build api`. The collection targets **`http://localhost:3000`**. Rebuild after every change to the API code: the container runs whatever image was last built, so a new route is missing until then. Running it in compose is what puts its logs in Loki and Grafana; Alloy only tails compose containers.
   To run the API on the host instead (`npx nx run api:serve`, with `PORT=3001` in `apps/api/.env`), set `baseUrl` in `environments/local.bru` to `http://localhost:3001`. Its logs go to your terminal, not Grafana.
3. The sandbox rows below.

## Sandbox data

The `Pricing` request and its examples name fixed offer ids (`019b1000-…`), set in `environments/local.bru`. They are test rows in the local database only, never in a migration or seed:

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

FX rates: `USD→THB 34.4`, `USD→JPY 150.12345678`, `THB→USD`, and the stale `THB→SGD`. The rates carry timestamps, so the stale one stays stale but the fresh ones age: after 36 hours a request that converts with a fresh rate (for example `currency=THB`) returns `fxStale: true` where its saved example says `false`. The default request uses the same currency, which reads no rate, so `bru run` keeps passing. Refresh them with `UPDATE pricing.fx_rate SET as_of = now() WHERE provider = 'sandbox' AND NOT (base_currency_code = 'THB' AND quote_currency_code = 'SGD');` (the THB to SGD row must stay old).

### Catalog sandbox rows

The `Catalog` requests use `categoryId` and `productId` from `environments/local.bru` (`019b1000-...0401` and `...0402`). Create them in the local database first: a category, an ACTIVE product in it with one variant whose `attributes` is `{"variantLabel": "Black / M"}`, and two offers of different sellers (`seller.seller_profile` with `kyc_status = 'APPROVED'`, `suspension_status = 'ACTIVE'`) with LIST prices and, for the THB assertion, a `USD to THB` row in `pricing.fx_rate`. The statements to build them are in `apps/api/test/catalog.integration.spec.ts`. No saved examples were captured yet.

## Notes

- Money is a string on the wire, so numeric assertions are quoted (`eq "99.99"`). A bare `99.99` is parsed as a number and would fail even though the API is right.
- The saved examples hold the responses captured from a real run. Timestamps in them (`fxAsOf`, `saleEndsAt`) and the `fxStale` flags are a snapshot, not something the collection re-checks.
- The live SALE (offer `…0302`) runs for 30 days from when the rows were created.
- Run from the CLI: `npx @usebruno/cli run --env local` inside `bruno/`.
