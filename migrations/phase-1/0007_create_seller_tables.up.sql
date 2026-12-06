-- seller.seller_profile and seller.kyc_application (data-model-erd.md, schema seller).
-- kyc_status and suspension_status are plain TEXT; their allowed values are code constants (ADR-0035).
-- seller_profile.user_id and kyc_application.reviewer_user_id are columns only: identity.user does not
-- exist yet and DB-12 adds those references.

CREATE TABLE IF NOT EXISTS seller.seller_profile (
  id                UUID        PRIMARY KEY DEFAULT uuidv7(),
  user_id           UUID        NOT NULL,
  -- ADR-0007: registration collects these, so each is NOT NULL on every path.
  business_name     TEXT        NOT NULL,
  tax_id            TEXT        NOT NULL,
  address_line_1    TEXT        NOT NULL,
  address_line_2    TEXT,
  city              TEXT        NOT NULL,
  state_region      TEXT,
  postal_code       TEXT        NOT NULL,
  country_code      CHAR(2)     NOT NULL,
  -- The profile's current standing; always reflects the latest application (not kyc_application.status).
  kyc_status        TEXT        NOT NULL,
  suspension_status TEXT        NOT NULL DEFAULT 'ACTIVE',
  -- NULL with suspension_status = SUSPENDED means a permanent suspension.
  suspended_until   TIMESTAMPTZ,
  suspension_reason TEXT,
  created_at        TIMESTAMPTZ NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL,
  CONSTRAINT ux_seller_profile_user_id UNIQUE (user_id),
  CONSTRAINT ck_seller_profile_country_code CHECK (country_code ~ '^[A-Z]{2}$')
);

-- Serves the suspension-expiry scheduler (US-P-18): only timed, still-active suspensions are ever polled.
CREATE INDEX IF NOT EXISTS ix_seller_profile_suspension_expiry
  ON seller.seller_profile (suspended_until)
  WHERE suspension_status = 'SUSPENDED' AND suspended_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS seller.kyc_application (
  id                        UUID        PRIMARY KEY DEFAULT uuidv7(),
  seller_profile_id         UUID        NOT NULL REFERENCES seller.seller_profile (id),
  -- The rejected application this one replaces (ADR-0021); NULL on a first application.
  supersedes_application_id UUID        REFERENCES seller.kyc_application (id),
  submitted_data            JSONB       NOT NULL,
  -- Encrypted-object-storage references, never document content.
  document_references       JSONB       NOT NULL,
  status                    TEXT        NOT NULL,
  reviewer_user_id          UUID,
  decision_reason           TEXT,
  submitted_at              TIMESTAMPTZ NOT NULL,
  decided_at                TIMESTAMPTZ,
  -- Computed once on insert from the 3 business day SLA (BRD 12 #14) and never recomputed.
  review_due_at             TIMESTAMPTZ NOT NULL,
  created_at                TIMESTAMPTZ NOT NULL,
  updated_at                TIMESTAMPTZ NOT NULL,
  CONSTRAINT ck_kyc_application_not_self_superseding CHECK (supersedes_application_id IS DISTINCT FROM id)
);

-- A rejected application is superseded at most once, so the resubmission history stays a chain.
CREATE UNIQUE INDEX IF NOT EXISTS ux_kyc_application_supersedes
  ON seller.kyc_application (supersedes_application_id)
  WHERE supersedes_application_id IS NOT NULL;

-- At most one application awaiting a decision per seller; the 409 on POST /seller/kyc (ADR-0021) holds under a race.
CREATE UNIQUE INDEX IF NOT EXISTS ux_kyc_application_one_open_per_seller
  ON seller.kyc_application (seller_profile_id)
  WHERE status IN ('PENDING', 'UNDER_REVIEW');

-- A seller's latest application, and its history newest first.
CREATE INDEX IF NOT EXISTS ix_kyc_application_seller_latest
  ON seller.kyc_application (seller_profile_id, submitted_at DESC, id DESC);

-- Admin queue: status filter, oldest first, keyset-paged on (submitted_at, id) (api-design/admin.md).
CREATE INDEX IF NOT EXISTS ix_kyc_application_queue
  ON seller.kyc_application (status, submitted_at, id);

-- Admin queue country filter reads submitted_data->>'country' (api-design/admin.md).
CREATE INDEX IF NOT EXISTS ix_kyc_application_country
  ON seller.kyc_application ((submitted_data ->> 'country'));

-- Overdue-review count and SLA badge: pending applications by deadline.
CREATE INDEX IF NOT EXISTS ix_kyc_application_pending_due
  ON seller.kyc_application (review_due_at)
  WHERE status = 'PENDING';
