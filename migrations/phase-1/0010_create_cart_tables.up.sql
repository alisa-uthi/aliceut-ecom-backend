-- cart.cart and cart.cart_item (data-model-erd.md, schema cart).
-- cart.user_id is a column only: DB-12 adds the reference to identity.user.
-- No price is persisted: the server recalculates the effective price at checkout.

CREATE TABLE IF NOT EXISTS cart.cart (
  id         UUID        PRIMARY KEY DEFAULT uuidv7(),
  user_id    UUID        NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  -- One authenticated cart per user.
  CONSTRAINT ux_cart_user_id UNIQUE (user_id)
);

CREATE TABLE IF NOT EXISTS cart.cart_item (
  id         UUID        PRIMARY KEY DEFAULT uuidv7(),
  cart_id    UUID        NOT NULL REFERENCES cart.cart (id),
  -- The offer is the sellable unit, so the item carries no product or variant column.
  offer_id   UUID        NOT NULL REFERENCES catalog.offer (id),
  quantity   INT         NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT ck_cart_item_quantity CHECK (quantity > 0),
  CONSTRAINT ux_cart_item_cart_offer UNIQUE (cart_id, offer_id)
);

-- Which carts hold an offer: the stale-line check when an offer is deactivated or removed.
CREATE INDEX IF NOT EXISTS ix_cart_item_offer_id ON cart.cart_item (offer_id);
