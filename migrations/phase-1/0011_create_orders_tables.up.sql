-- orders sequences, order, fulfillment, fulfillment_item, payment_attempt and idempotency_key
-- (data-model-erd.md, schema orders). Status, outcome and payment status are plain TEXT; their
-- allowed values are code constants (ADR-0035).
-- References to identity.user, seller.seller_profile and pricing.currency are columns only here:
-- DB-12 adds them. References to catalog.offer are inline, since that table already exists.

-- Human-facing identifiers come from per-type sequences, not from the row UUID (a UUIDv7 prefix is a timestamp).
-- START 1000 so the first identifier issued is not recognisable as the platform's first order.
CREATE SEQUENCE IF NOT EXISTS orders.order_display_seq START 1000 INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS orders.fulfillment_display_seq START 1000 INCREMENT 1;
CREATE SEQUENCE IF NOT EXISTS orders.tracking_display_seq START 1000 INCREMENT 1;

-- One table protects every mutation that must not be applied twice, for any actor.
-- order_id is a plain column until orders.order exists; the FK is added below.
CREATE TABLE IF NOT EXISTS orders.idempotency_key (
  id            UUID        PRIMARY KEY DEFAULT uuidv7(),
  actor_user_id UUID        NOT NULL,
  key           TEXT        NOT NULL,
  -- Rejects reuse of a key with a different request body.
  request_hash  TEXT        NOT NULL,
  -- NULL while processing, then the order the request produced.
  order_id      UUID,
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL,
  CONSTRAINT ux_idempotency_key_actor_key UNIQUE (actor_user_id, key)
);

-- Serves the idempotency-key cleanup job.
CREATE INDEX IF NOT EXISTS ix_idempotency_key_expires_at ON orders.idempotency_key (expires_at);

-- One order per checkout attempt. It has no stored status: the order-level status is derived on read
-- from its placed fulfillments and must never gain a column.
CREATE TABLE IF NOT EXISTS orders."order" (
  id                         UUID          PRIMARY KEY DEFAULT uuidv7(),
  display_id                 TEXT          NOT NULL DEFAULT 'ORD-' || lpad(nextval('orders.order_display_seq')::text, 9, '0'),
  buyer_id                   UUID          NOT NULL,
  -- The buyer display currency for the whole order, immutable after checkout.
  currency_code              CHAR(3)       NOT NULL,
  placement_outcome          TEXT          NOT NULL,
  -- Immutable address copy; no FK to the mutable identity.address.
  shipping_address_snapshot  JSONB         NOT NULL,
  -- The key is a replay guard that expires; the order is permanent, so deleting the key only nulls the link (ADR-0024).
  idempotency_key_id         UUID          REFERENCES orders.idempotency_key (id) ON DELETE SET NULL,
  placed_at                  TIMESTAMPTZ   NOT NULL,
  -- Sum of the fulfillments' buyer_currency_total, in currency_code, as captured. Never recomputed from live FX.
  buyer_currency_grand_total NUMERIC(19,4) NOT NULL,
  created_at                 TIMESTAMPTZ   NOT NULL,
  updated_at                 TIMESTAMPTZ   NOT NULL,
  CONSTRAINT ux_order_display_id UNIQUE (display_id),
  CONSTRAINT ck_order_buyer_currency_grand_total CHECK (buyer_currency_grand_total >= 0)
);

ALTER TABLE orders.idempotency_key
  ADD CONSTRAINT fk_idempotency_key_order FOREIGN KEY (order_id) REFERENCES orders."order" (id);

-- Buyer order history, newest first.
CREATE INDEX IF NOT EXISTS ix_order_buyer_placed ON orders."order" (buyer_id, placed_at DESC, id DESC);
-- The FK checks when an idempotency key is deleted.
CREATE INDEX IF NOT EXISTS ix_order_idempotency_key_id
  ON orders."order" (idempotency_key_id) WHERE idempotency_key_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_idempotency_key_order_id
  ON orders.idempotency_key (order_id) WHERE order_id IS NOT NULL;

-- One fulfillment per seller/currency group within a checkout. All money columns are snapshots.
CREATE TABLE IF NOT EXISTS orders.fulfillment (
  id                     UUID          PRIMARY KEY DEFAULT uuidv7(),
  display_id             TEXT          NOT NULL DEFAULT 'FUL-' || lpad(nextval('orders.fulfillment_display_seq')::text, 9, '0'),
  order_id               UUID          NOT NULL REFERENCES orders."order" (id),
  seller_profile_id      UUID          NOT NULL,
  -- seller_profile.business_name captured at placement; the seller may rename later.
  seller_name_snapshot   VARCHAR(200)  NOT NULL,
  -- The native_currency_code of every offer in this group.
  currency_code          CHAR(3)       NOT NULL,
  status                 TEXT          NOT NULL,
  shipping_method        TEXT          NOT NULL,
  shipping_cost          NUMERIC(19,4) NOT NULL,
  tax_total              NUMERIC(19,4) NOT NULL,
  total_amount           NUMERIC(19,4) NOT NULL,
  buyer_display_currency CHAR(3)       NOT NULL,
  buyer_currency_total   NUMERIC(19,4) NOT NULL,
  tracking_number        TEXT          NOT NULL DEFAULT 'TRK-' || lpad(nextval('orders.tracking_display_seq')::text, 9, '0'),
  -- placed_at + the platform fulfillment window; no randomisation.
  estimated_delivery_at  TIMESTAMPTZ   NOT NULL,
  placed_at              TIMESTAMPTZ   NOT NULL,
  shipped_at             TIMESTAMPTZ,
  delivered_at           TIMESTAMPTZ,
  refunded_at            TIMESTAMPTZ,
  cancelled_at           TIMESTAMPTZ,
  -- The seller's refund reason, published on fulfillment.refunded (ADR-0022).
  refund_reason          TEXT,
  created_at             TIMESTAMPTZ   NOT NULL,
  updated_at             TIMESTAMPTZ   NOT NULL,
  CONSTRAINT ux_fulfillment_display_id UNIQUE (display_id),
  CONSTRAINT ck_fulfillment_shipping_cost CHECK (shipping_cost >= 0),
  CONSTRAINT ck_fulfillment_tax_total CHECK (tax_total >= 0),
  CONSTRAINT ck_fulfillment_total_amount CHECK (total_amount >= 0),
  CONSTRAINT ck_fulfillment_buyer_currency_total CHECK (buyer_currency_total >= 0),
  CONSTRAINT ck_fulfillment_refund_reason CHECK (char_length(refund_reason) <= 500)
);

CREATE INDEX IF NOT EXISTS ix_fulfillment_order_id ON orders.fulfillment (order_id);
-- Seller order list and status filter, newest first.
CREATE INDEX IF NOT EXISTS ix_fulfillment_seller_status_placed
  ON orders.fulfillment (seller_profile_id, status, placed_at DESC, id DESC);

-- Immutable line-item snapshot, created in the checkout transaction and never updated (no updated_at).
CREATE TABLE IF NOT EXISTS orders.fulfillment_item (
  id                        UUID          PRIMARY KEY DEFAULT uuidv7(),
  fulfillment_id            UUID          NOT NULL REFERENCES orders.fulfillment (id),
  -- Identifies the source offer, not the price source.
  offer_id                  UUID          NOT NULL REFERENCES catalog.offer (id),
  -- catalog.offer.product_id snapshotted at checkout so every fulfillment.* item can carry it (ADR-0025).
  product_id                UUID          NOT NULL,
  product_title_snapshot    TEXT          NOT NULL,
  variant_label_snapshot    TEXT,
  quantity                  INT           NOT NULL,
  unit_price                NUMERIC(19,4) NOT NULL,
  currency_code             CHAR(3)       NOT NULL,
  tax                       NUMERIC(19,4) NOT NULL,
  buyer_currency_unit_price NUMERIC(19,4) NOT NULL,
  buyer_currency_tax        NUMERIC(19,4) NOT NULL,
  -- 1.00000000 when seller and buyer currencies match, so no reader branches on a null rate.
  fx_rate_used_at_capture   NUMERIC(19,8) NOT NULL DEFAULT 1.00000000,
  created_at                TIMESTAMPTZ   NOT NULL,
  CONSTRAINT ck_fulfillment_item_quantity CHECK (quantity > 0),
  CONSTRAINT ck_fulfillment_item_unit_price CHECK (unit_price >= 0),
  CONSTRAINT ck_fulfillment_item_tax CHECK (tax >= 0),
  CONSTRAINT ck_fulfillment_item_buyer_currency_unit_price CHECK (buyer_currency_unit_price >= 0),
  CONSTRAINT ck_fulfillment_item_buyer_currency_tax CHECK (buyer_currency_tax >= 0),
  CONSTRAINT ck_fulfillment_item_fx_rate CHECK (fx_rate_used_at_capture > 0)
);

CREATE INDEX IF NOT EXISTS ix_fulfillment_item_fulfillment_id ON orders.fulfillment_item (fulfillment_id);
CREATE INDEX IF NOT EXISTS ix_fulfillment_item_offer_id ON orders.fulfillment_item (offer_id);

-- A log of simulated charge attempts, not a ledger: a refund writes no row here.
CREATE TABLE IF NOT EXISTS orders.payment_attempt (
  id                    UUID          PRIMARY KEY DEFAULT uuidv7(),
  fulfillment_id        UUID          NOT NULL REFERENCES orders.fulfillment (id),
  provider              TEXT          NOT NULL,
  method                TEXT          NOT NULL,
  status                TEXT          NOT NULL,
  -- Safe display detail; never a PAN or CVV.
  masked_payment_detail TEXT          NOT NULL,
  amount                NUMERIC(19,4) NOT NULL,
  currency_code         CHAR(3)       NOT NULL,
  idempotency_key_id    UUID          REFERENCES orders.idempotency_key (id) ON DELETE SET NULL,
  -- Attempts are append-only, so no updated_at.
  created_at            TIMESTAMPTZ   NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_payment_attempt_fulfillment_id ON orders.payment_attempt (fulfillment_id);
CREATE INDEX IF NOT EXISTS ix_payment_attempt_idempotency_key_id
  ON orders.payment_attempt (idempotency_key_id) WHERE idempotency_key_id IS NOT NULL;
