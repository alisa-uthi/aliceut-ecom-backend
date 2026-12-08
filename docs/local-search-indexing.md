# Trying the search index consumers locally

Nothing in the API writes `product.changed` or `offer.changed` yet, so this walkthrough seeds fixture events straight into the outbox. The relay (the `outbox-relay` service) publishes them to Kafka, the twelve `search.*` consumer groups apply them, and you read the result in Elasticsearch.

## 1. Start the stack

```bash
docker compose --profile search up -d --build
docker compose logs -f outbox-relay search-product-changed-consumer search-offer-changed-consumer
# every consumer is its own service: `docker compose logs -f $(docker compose --profile search config --services | grep -- -consumer)` follows all twelve
```

Each of the twelve `search-<topic>-consumer` services logs `products index created` (once, by whichever starts first, under a Postgres advisory lock) or `verified`, then `search consumer started`. Press Ctrl+C to leave the log. After a restart the groups join within seconds to about 20 seconds, so wait until all twelve services are healthy (`docker compose ps`). `docker compose ps` should show `kafka-init` and `schema-init` as exited 0: they provision the topics (including every `<group>.dlq`) and register the Avro schemas.

The consumers publish no host port, so read a consumer's health from inside its container: `docker exec aliceut_search_offer_changed_consumer node -e "require('http').get('http://localhost:3010/api/v1/health', r => { let b=''; r.on('data', c => b += c); r.on('end', () => console.log(r.statusCode, b)) })"`. The `consumers` check lists that process's one group with `assignedPartitions`.

Git Bash on Windows rewrites paths that start with `/`, so put `MSYS_NO_PATHCONV=1` before any `docker compose exec ... /opt/kafka/bin/...` command below (for example `MSYS_NO_PATHCONV=1 docker compose exec kafka /opt/kafka/bin/kafka-topics.sh ...`); otherwise the path becomes `C:/Program Files/Git/opt/...`.

Set the database URL once for the seed tool (use your `.env` values; these are the compose defaults):

```bash
export DATABASE_URL=postgresql://aliceut_app:change_me_postgres@localhost:5432/aliceut
```

PowerShell: `$env:DATABASE_URL = "postgresql://aliceut_app:change_me_postgres@localhost:5432/aliceut"`.

## 2. Build a product from four domains

```bash
npm run search:seed-events -- --scenario basic
```

Within a couple of seconds (about 0.3 s after the seed command returned in a local run; the command itself takes a few seconds to start up):

```bash
curl -s localhost:9200/products/_doc/0192b3c4-0000-7000-8000-000000000001?pretty
```

Expect `title` "Seed Headphones", two entries in `offers`, `in_stock: true`, and `lowest_offer_id` `...0012` (seller B, 15.0000 beats 20.0000). The same document is browsable in Elasticvue at http://localhost:9280. Run the Bruno request `Search/Search Product` with `q=Seed` and the product appears.

## 3. Walk the other behaviours

The index mapping lives in the search consumer images. After pulling this change, rebuild them with `docker compose --profile search up -d --build $(docker compose --profile search config --services | grep -- -consumer)`, delete the old local index once with `curl -s -X DELETE localhost:9200/products`, and the next consumer start-up recreates it. A bare `docker compose restart` does not pick up code changes (see Reset).

| Command | Expect in the document |
|---|---|
| `--scenario suspend` | seller B's entry has `seller_active: false`; `lowest_offer_id` moves to `...0011`; B no longer drives the price |
| `--scenario reinstate` | B is the lowest offer again |
| `--scenario deactivate` | offer A's entry stays with `status: INACTIVE` and `available_qty` 10 and is excluded from the rollups (after `basic`, B is already the lowest, so `lowest_offer_id` stays B) |
| `--scenario reactivate` (run it as a separate command, after `deactivate`) | A is `ACTIVE` again and `in_stock` is true with `available_qty` 10, without any inventory event; if B is still suspended, A is the lowest offer |
| `--scenario rename` | seller A's `seller_name` is "Seed Seller A (renamed)" on every entry of A |
| `--scenario fx` | USD offers gain `display_prices.THB`, `JPY`, `SGD` (amount x rate, 4 decimals, half-up) |
| `--scenario remove-offer` | offer A's entry is gone and the rollups recompute; the document stays |
| `--scenario remove-product` | the document is deleted (the only event that deletes one) |

To see a visible rollup effect, run `suspend` first (B leaves the rollups and A becomes the lowest offer), then `deactivate` (A leaves too): the product now has no `lowest_offer_id` or `display_prices` and `in_stock` is false, while both entries remain in `offers[]` with their stock. Then `reinstate` and `reactivate` bring them back.

Offers that are deactivated (`offer.changed` with a status other than ACTIVE) or flagged (`listing.flagged`) keep their entry and its stock; only `remove-offer` (a soft delete, and likewise `moderation.listing.removed`) removes the entry. Deactivated and flagged entries are kept indefinitely, so `offers[]` can hold inactive entries; this is by design.

Writes to a field with several writers (`seller_active`, `available_qty`, `status`) carry the event's `occurred_at` and are ignored when older than what the entry already holds. Run the scenarios one command at a time so each gets a later `occurred_at` than the one before.

## 4. See the dedupe

Note the document's `_version` BEFORE running `--replay`:

```bash
curl -s localhost:9200/products/_doc/0192b3c4-0000-7000-8000-000000000001 | grep -o '"_version":[0-9]*'
```

Then replay:

```bash
npm run search:seed-events -- --replay
```

The relay republishes the same event ids. Every group finds its `event_id` in `platform.processed_event` and skips the side effect; nothing is logged for a skipped duplicate. Evidence that dedupe worked:

- The `_version` is unchanged (run the `curl` above again).
- The `processed_event` row counts per group do not grow:

  ```bash
  docker compose exec postgres psql -U aliceut_app -d aliceut -c "select consumer_group, count(*) from platform.processed_event group by 1 order by 1"
  ```

- The outbox rows return to `PUBLISHED`:

  ```bash
  docker compose exec postgres psql -U aliceut_app -d aliceut -c "select publication_status, count(*) from platform.outbox_event where correlation_id = '0192b3c4-0000-7000-8000-5eed00000001' group by 1"
  ```

If the `poison` scenario was seeded earlier, `--replay` resets that row too and it dead-letters a second time (it is not a duplicate, because a failed event never gets a `processed_event` row), so a second message on `search.offer-changed.dlq` is expected.

## 5. See a dead letter

```bash
npm run search:seed-events -- --scenario poison
```

The payload satisfies the Avro schema (so the relay publishes it) but has no `LIST` price, so the consumer cannot index it. The `search-offer-changed-consumer` log shows `search consumer dead-lettered a message`, and the original bytes are on the group's DLQ with the reason in headers:

```bash
docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 \
  --topic search.offer-changed.dlq --from-beginning --max-messages 1 \
  --property print.headers=true --property print.key=true
```

Look for `x-dlq-reason:NON_RETRYABLE`. The `search.offer-changed` group keeps consuming; one bad message does not stall it. No `processed_event` row exists for it, so a replay after a fix is not skipped.

## 6. See a retry

Stop Elasticsearch, seed, then start it again:

```bash
docker compose stop elasticsearch
npm run search:seed-events -- --scenario suspend
```

In a second terminal (or after pressing Ctrl+C), follow the logs. Expect `search consumer attempt failed; retrying` with growing waits:

```bash
docker compose logs -f search-suspension-expired-consumer search-seller-suspended-consumer
```

Start Elasticsearch again:

```bash
docker compose start elasticsearch
```

Once Elasticsearch is healthy the message is applied without being dead-lettered. After `SEARCH_CONSUMER_RETRY_WINDOW_MS` (default 10 minutes) of continuous failure it would go to the DLQ instead.

## Reset

The mapping lives in the search consumer images, so a change to it needs a rebuild: a bare `docker compose restart` does NOT pick up code changes. After the ordering-guard change the `products` mapping gained `seller_active_at`, `available_qty_at` and `status_at`, and an index created before that fails every consumer's start-up drift check, by design (the bootstrap never edits a live mapping). Once, rebuild the image, delete the old index, and the new image's start-up recreates it:

```bash
CONSUMERS=$(docker compose --profile search config --services | grep -- -consumer)
docker compose stop $CONSUMERS
docker compose build $CONSUMERS
curl -s -X DELETE localhost:9200/products
docker compose --profile search up -d $CONSUMERS
```

The general reset (no code change) is the same delete followed by a restart:

```bash
curl -s -X DELETE localhost:9200/products   # the next consumer to start recreates it
docker compose restart $(docker compose --profile search config --services | grep -- -consumer)
```

To replay everything into a fresh index, also delete the group offsets: stop the consumer services, then `docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9092 --delete --group search.product-changed` (repeat per group), and delete the group's rows from `platform.processed_event`.
