-- inventory.stock and inventory.stock_reservation (data-model-erd.md, schema inventory).
-- reservation status is plain TEXT; its allowed values are a code constant (ADR-0035).
-- stock_reservation.order_id and fulfillment_id are columns only: orders.* does not exist yet and
-- DB-12 adds those references.

CREATE TABLE IF NOT EXISTS inventory.stock (
  offer_id            UUID        PRIMARY KEY REFERENCES catalog.offer (id),
  -- Copy of catalog.offer.product_id, written with the row when the offer is created (ADR-0026).
  product_id          UUID        NOT NULL,
  on_hand_qty         INT         NOT NULL,
  reserved_qty        INT         NOT NULL DEFAULT 0,
  low_stock_threshold SMALLINT    NOT NULL DEFAULT 5,
  -- Optimistic-lock counter.
  version             BIGINT      NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL,
  updated_at          TIMESTAMPTZ NOT NULL,
  CONSTRAINT ck_stock_on_hand_qty CHECK (on_hand_qty >= 0),
  -- Reserved units are physically held, so on-hand can never fall below them.
  CONSTRAINT ck_stock_reserved_qty CHECK (reserved_qty >= 0 AND reserved_qty <= on_hand_qty),
  CONSTRAINT ck_stock_low_stock_threshold CHECK (low_stock_threshold > 0)
);

CREATE INDEX IF NOT EXISTS ix_stock_product_id ON inventory.stock (product_id);

CREATE TABLE IF NOT EXISTS inventory.stock_reservation (
  id             UUID        PRIMARY KEY DEFAULT uuidv7(),
  offer_id       UUID        NOT NULL REFERENCES inventory.stock (offer_id),
  order_id       UUID        NOT NULL,
  -- NULL until the fulfillment row for the seller group exists in the same checkout transaction.
  fulfillment_id UUID,
  quantity       INT         NOT NULL,
  status         TEXT        NOT NULL,
  -- Active reservations expire after 15 minutes.
  expires_at     TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL,
  CONSTRAINT ck_stock_reservation_quantity CHECK (quantity > 0)
);

-- Release and consumption are scoped on the fulfillment.
CREATE INDEX IF NOT EXISTS ix_stock_reservation_fulfillment_id
  ON inventory.stock_reservation (fulfillment_id);

-- The expiry sweep: ACTIVE reservations past expires_at that never acquired a fulfillment.
CREATE INDEX IF NOT EXISTS ix_stock_reservation_expiry
  ON inventory.stock_reservation (expires_at)
  WHERE status = 'ACTIVE' AND fulfillment_id IS NULL;

-- Reservations of one checkout, and of one offer.
CREATE INDEX IF NOT EXISTS ix_stock_reservation_order_id ON inventory.stock_reservation (order_id);
CREATE INDEX IF NOT EXISTS ix_stock_reservation_offer_id ON inventory.stock_reservation (offer_id);
