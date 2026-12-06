-- catalog.category, product, product_variant, product_image and offer (data-model-erd.md, schema catalog).
-- Cross-schema FKs (offer.seller_profile_id, product.created_by_seller_id, offer.native_currency_code)
-- are columns only here: their targets belong to later migrations and DB-12 adds the references.

CREATE TABLE IF NOT EXISTS catalog.category (
  id            UUID        PRIMARY KEY DEFAULT uuidv7(),
  parent_id     UUID        REFERENCES catalog.category (id),
  name          TEXT        NOT NULL,
  slug          TEXT        NOT NULL,
  is_prohibited BOOLEAN     NOT NULL DEFAULT false,
  created_at    TIMESTAMPTZ NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL
);

-- Slug is unique among siblings. NULLS NOT DISTINCT makes root categories (parent_id IS NULL) collide too.
CREATE UNIQUE INDEX IF NOT EXISTS ux_category_parent_slug
  ON catalog.category (parent_id, slug) NULLS NOT DISTINCT;

CREATE TABLE IF NOT EXISTS catalog.product (
  id                   UUID                  PRIMARY KEY DEFAULT uuidv7(),
  category_id          UUID                  NOT NULL REFERENCES catalog.category (id),
  created_by_seller_id UUID,
  title                TEXT                  NOT NULL,
  description          TEXT,
  brand                TEXT,
  status               catalog.product_status NOT NULL,
  source_reference     TEXT,
  attributes           JSONB,
  created_at           TIMESTAMPTZ           NOT NULL,
  updated_at           TIMESTAMPTZ           NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_product_category_id ON catalog.product (category_id);
CREATE INDEX IF NOT EXISTS ix_product_created_by_seller_id ON catalog.product (created_by_seller_id)
  WHERE created_by_seller_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS catalog.product_variant (
  id         UUID        PRIMARY KEY DEFAULT uuidv7(),
  product_id UUID        NOT NULL REFERENCES catalog.product (id),
  sku        TEXT        NOT NULL,
  attributes JSONB       NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  -- Backs the default-variant upsert: ON CONFLICT (product_id, sku) DO NOTHING (ADR-0013).
  CONSTRAINT ux_product_variant_product_sku UNIQUE (product_id, sku),
  -- Target of the offer composite FK, so a variant can only be used by offers of its own product.
  CONSTRAINT ux_product_variant_id_product UNIQUE (id, product_id)
);

CREATE TABLE IF NOT EXISTS catalog.product_image (
  id          UUID        PRIMARY KEY DEFAULT uuidv7(),
  product_id  UUID        NOT NULL REFERENCES catalog.product (id),
  -- An object key (products/<sellerProfileId>/<uuidv7>.<ext>), never a URL (ADR-0003).
  storage_key TEXT        NOT NULL,
  alt_text    TEXT,
  position    SMALLINT    NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL,
  CONSTRAINT ux_product_image_product_position UNIQUE (product_id, position),
  CONSTRAINT ck_product_image_storage_key_not_url CHECK (storage_key !~* '^[a-z][a-z0-9+.-]*://')
);

CREATE TABLE IF NOT EXISTS catalog.offer (
  id                    UUID                 PRIMARY KEY DEFAULT uuidv7(),
  seller_profile_id     UUID                 NOT NULL,
  product_id            UUID                 NOT NULL REFERENCES catalog.product (id),
  variant_id            UUID                 NOT NULL,
  native_currency_code  CHAR(3)              NOT NULL,
  status                catalog.offer_status NOT NULL,
  status_changed_reason TEXT,
  created_at            TIMESTAMPTZ          NOT NULL,
  updated_at            TIMESTAMPTZ          NOT NULL,
  -- ADR-0013: the variant must belong to the offer's product.
  CONSTRAINT fk_offer_variant_product FOREIGN KEY (variant_id, product_id)
    REFERENCES catalog.product_variant (id, product_id),
  CONSTRAINT ck_offer_status_changed_reason CHECK (
    status_changed_reason IS NULL OR status_changed_reason IN
      ('SUSPENSION', 'ADMIN_REMOVAL', 'SELLER_DEACTIVATED', 'SELLER_MANUAL', 'AUTO_MODERATION')
  )
);

CREATE INDEX IF NOT EXISTS ix_offer_product_id ON catalog.offer (product_id);
CREATE INDEX IF NOT EXISTS ix_offer_variant_id ON catalog.offer (variant_id);
CREATE INDEX IF NOT EXISTS ix_offer_seller_profile_status ON catalog.offer (seller_profile_id, status);
