# Seed data: a curated stand-in, NOT the Kaggle dataset

`products.json` holds 100 products that were **written by hand for this repo**. They are modelled on the
shape of the Kaggle "Amazon Product Data" listing (title, brand, description, category path, price) but
they are **not** taken from it. Titles, brands, descriptions and prices are invented; the brands are
fictional. Do not describe this file as the Kaggle dataset anywhere.

The real dataset needs a Kaggle account and licence acceptance, so it cannot be checked in or downloaded
by CI. The file exists so `npm run seed:dev` works on a fresh clone with no credentials.

## Files

- `products.json`: 6 top-level categories (electronics, books, home, apparel, kitchen, sports), 30 categories in total
  with subcategories, and 100 products. `price_usd` is a decimal **string**; the loader converts it to each seller's
  native currency with fixed factors (`tools/dev/seed/currency.ts`), never live FX.
- `accounts.json`: the four demo accounts of US-P-06 and the seeded sellers. The passwords are the demo values
  documented in the user story and BRD section 11. They are not secrets, and the seed refuses to run when `NODE_ENV=production`.

## Swapping in the real Kaggle data

1. Download the dataset yourself from Kaggle (accept its licence) into a directory **outside** the repo.
2. Write a one-off converter (not checked in, or kept under `tools/dev/seed/convert/` once it exists) that maps each
   row to the `FixtureProduct` shape in `tools/dev/seed/fixture.ts`:
   - `source_reference`: `kaggle:<asin or row id>` (this is `catalog.product.source_reference`, the seed traceability column)
   - `title`, `brand`, `description`: from the row, trimmed
   - `category`: `[top-level slug, subcategory slug]`, mapped from the Kaggle category path onto the six top-level slugs
     (add any new subcategory to `categories`)
   - `price_usd`: a decimal **string** such as `"24.95"`, never a JSON number
   - `variants`: at least one `{ sku, label, attributes }`; `label` becomes `attributes.variantLabel` (ADR-0002)
   - `image_count`: how many placeholder image keys to create (no files are uploaded)
3. Keep exactly 100 products spanning at least 6 top-level categories. `validateFixture` fails loudly otherwise.
4. Run `npm run seed:dev` against a **fresh** database. Ids derive from `source_reference`, so switching datasets on a
   database that already holds the curated one adds the new rows next to the old ones; reset the dev database first.

## Operational caveats

- `--no-events` cannot be recovered by a later run. Outbox events are written only for rows inserted in that same run, so
  after `--no-events` a plain rerun inserts nothing and writes no events. To populate search afterwards, reset the dev
  database (and re-run migrations) and seed again with events on.
- Editing or reordering `products.json` on a non-fresh database needs a reset too: existing rows are never updated
  (`ON CONFLICT DO NOTHING`), only new keys are inserted. Seller assignment, variant choice and stock derive from a hash of
  `source_reference`, so merely reordering the file does not change them.
- Guard: the seed runs only when `NODE_ENV` is unset, `development`, `test` or `local`, and `DATABASE_URL` points at
  `localhost`, `127.0.0.1`, `::1` or the compose service `postgres`. For a shared dev database set
  `SEED_ALLOW_REMOTE_HOST=<exact host>`. That does not cover the ADMIN demo account, which additionally needs
  `SEED_ALLOW_REMOTE_ADMIN=1`.
- If one of the demo emails already exists under an id the seed did not create, the whole run aborts and names the email.
