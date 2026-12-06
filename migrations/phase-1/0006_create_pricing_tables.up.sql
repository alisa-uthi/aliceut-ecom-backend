-- pricing.currency, offer_price and fx_rate (data-model-erd.md, schema pricing).
-- price_type is plain TEXT; its allowed values (LIST, SALE) are a code constant (ADR-0035).

CREATE TABLE IF NOT EXISTS pricing.currency (
  code                    CHAR(3)     PRIMARY KEY,
  minor_unit_scale        SMALLINT    NOT NULL,
  is_seller_price_allowed BOOLEAN     NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL,
  updated_at              TIMESTAMPTZ NOT NULL,
  -- Amounts are stored with four fractional digits, so a scale above four cannot be represented.
  CONSTRAINT ck_currency_minor_unit_scale CHECK (minor_unit_scale BETWEEN 0 AND 4)
);

-- Reference rows: the four V1 seller currencies, which are also the buyer display currencies.
INSERT INTO pricing.currency (code, minor_unit_scale, is_seller_price_allowed, created_at, updated_at)
VALUES ('USD', 2, true, now(), now()),
       ('THB', 2, true, now(), now()),
       ('JPY', 0, true, now(), now()),
       ('SGD', 2, true, now(), now())
ON CONFLICT (code) DO NOTHING;

-- No currency column: the currency of a price is catalog.offer.native_currency_code of its offer.
CREATE TABLE IF NOT EXISTS pricing.offer_price (
  id          UUID          PRIMARY KEY DEFAULT uuidv7(),
  offer_id    UUID          NOT NULL REFERENCES catalog.offer (id),
  amount      NUMERIC(19,4) NOT NULL,
  price_type  TEXT          NOT NULL,
  min_qty     INT           NOT NULL DEFAULT 1,
  starts_at   TIMESTAMPTZ,
  ends_at     TIMESTAMPTZ,
  inactive_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ   NOT NULL,
  updated_at  TIMESTAMPTZ   NOT NULL,
  CONSTRAINT ck_offer_price_amount CHECK (amount >= 0),
  -- V1 writes only 1; relaxing this CHECK is the single schema change a quantity break needs.
  CONSTRAINT ck_offer_price_min_qty CHECK (min_qty = 1),
  -- A SALE carries a bounded valid interval; every other price type carries none.
  CONSTRAINT ck_offer_price_validity_window CHECK (
    (price_type = 'SALE' AND starts_at IS NOT NULL AND ends_at IS NOT NULL AND ends_at > starts_at)
    OR (price_type <> 'SALE' AND starts_at IS NULL AND ends_at IS NULL)
  ),
  -- US-S-04b: overlapping live SALE periods for one offer are rejected by the database.
  -- Needs btree_gist (migration 0001) for the uuid equality operator.
  CONSTRAINT ex_offer_price_sale_overlap EXCLUDE USING gist (
    offer_id WITH =, tstzrange(starts_at, ends_at) WITH &&
  ) WHERE (price_type = 'SALE' AND inactive_at IS NULL)
);

-- At most one live LIST row per offer (min_qty is always 1, so the key is effectively the offer).
CREATE UNIQUE INDEX IF NOT EXISTS ux_offer_price_live_list
  ON pricing.offer_price (offer_id, price_type, min_qty)
  WHERE price_type = 'LIST' AND inactive_at IS NULL;

-- Effective-price resolution reads an offer's live rows.
CREATE INDEX IF NOT EXISTS ix_offer_price_offer_live
  ON pricing.offer_price (offer_id)
  WHERE inactive_at IS NULL;

-- One row per ordered currency pair, upserted in place on every refresh; no history (ADR-0016).
-- The rows are written by the FX refresh scheduler, never by a migration.
CREATE TABLE IF NOT EXISTS pricing.fx_rate (
  base_currency_code  CHAR(3)       NOT NULL REFERENCES pricing.currency (code),
  quote_currency_code CHAR(3)       NOT NULL REFERENCES pricing.currency (code),
  rate                NUMERIC(19,8) NOT NULL,
  as_of               TIMESTAMPTZ   NOT NULL,
  provider            TEXT          NOT NULL,
  created_at          TIMESTAMPTZ   NOT NULL,
  updated_at          TIMESTAMPTZ   NOT NULL,
  PRIMARY KEY (base_currency_code, quote_currency_code),
  CONSTRAINT ck_fx_rate_positive CHECK (rate > 0)
);
