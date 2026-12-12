-- identity.user, oauth_identity, refresh_session, address, email_verification_token and
-- password_reset_token (data-model-erd.md, schema identity).
-- account_type, status, provider and portal are plain TEXT; their allowed values are code constants (ADR-0035).
-- user.preferred_currency is a column only: DB-12 adds the reference to pricing.currency.

CREATE TABLE IF NOT EXISTS identity."user" (
  id                        UUID         PRIMARY KEY DEFAULT uuidv7(),
  email                     TEXT         NOT NULL,
  full_name                 TEXT         NOT NULL,
  -- One user may hold BUYER + SELLER; ADMIN is never co-held (enforced by the application).
  roles                     TEXT[]       NOT NULL DEFAULT ARRAY['BUYER'],
  email_verified            BOOLEAN      NOT NULL DEFAULT false,
  account_type              TEXT         NOT NULL,
  -- NULL for OAuth-only accounts; an argon2id hash, never plaintext.
  password_hash             TEXT,
  status                    TEXT         NOT NULL,
  preferred_currency        CHAR(3),
  business_name             VARCHAR(120),
  -- An object key (logos/{userId}/{uuid}.{ext}), never a URL (ADR-0023).
  business_logo_storage_key TEXT,
  created_at                TIMESTAMPTZ  NOT NULL,
  updated_at                TIMESTAMPTZ  NOT NULL,
  CONSTRAINT ck_user_roles_not_empty CHECK (cardinality(roles) > 0),
  CONSTRAINT ck_user_logo_storage_key_not_url CHECK (
    business_logo_storage_key IS NULL OR business_logo_storage_key !~* '^[a-z][a-z0-9+.-]*://'
  )
);

-- Email is unique case-insensitively.
CREATE UNIQUE INDEX IF NOT EXISTS ux_user_email_lower ON identity."user" (LOWER(email));

CREATE TABLE IF NOT EXISTS identity.oauth_identity (
  id               UUID        PRIMARY KEY DEFAULT uuidv7(),
  user_id          UUID        NOT NULL REFERENCES identity."user" (id),
  provider         TEXT        NOT NULL,
  provider_subject TEXT        NOT NULL,
  verified_email   TEXT,
  created_at       TIMESTAMPTZ NOT NULL,
  updated_at       TIMESTAMPTZ NOT NULL,
  CONSTRAINT ux_oauth_identity_provider_subject UNIQUE (provider, provider_subject)
);

CREATE INDEX IF NOT EXISTS ix_oauth_identity_user_id ON identity.oauth_identity (user_id);

CREATE TABLE IF NOT EXISTS identity.refresh_session (
  id              UUID        PRIMARY KEY DEFAULT uuidv7(),
  user_id         UUID        NOT NULL REFERENCES identity."user" (id),
  -- Only a hash of the refresh token is stored.
  token_hash      TEXT        NOT NULL,
  expires_at      TIMESTAMPTZ NOT NULL,
  -- Set on rotation and logout; non-null means the session may no longer be used.
  revoked_at      TIMESTAMPTZ,
  -- The session issued by the rotation that revoked this row. SET NULL so the cleanup job
  -- can delete an ancestor without tripping the pointer on its survivor (ADR-0024).
  replaced_by_id  UUID        REFERENCES identity.refresh_session (id) ON DELETE SET NULL,
  device_metadata JSONB,
  created_at      TIMESTAMPTZ NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL,
  CONSTRAINT ux_refresh_session_token_hash UNIQUE (token_hash)
);

CREATE INDEX IF NOT EXISTS ix_refresh_session_user_id ON identity.refresh_session (user_id);
-- ADR-0024: the self-FK check on every delete, and one index per cleanup arm.
CREATE INDEX IF NOT EXISTS ix_refresh_replaced_by
  ON identity.refresh_session (replaced_by_id) WHERE replaced_by_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_refresh_revoked_at
  ON identity.refresh_session (revoked_at) WHERE revoked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_refresh_lapsed_expires_at
  ON identity.refresh_session (expires_at) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS identity.address (
  id             UUID        PRIMARY KEY DEFAULT uuidv7(),
  user_id        UUID        NOT NULL REFERENCES identity."user" (id),
  label          TEXT,
  recipient_name TEXT        NOT NULL,
  address_line_1 TEXT        NOT NULL,
  address_line_2 TEXT,
  city           TEXT        NOT NULL,
  state_region   TEXT,
  postal_code    TEXT        NOT NULL,
  country_code   CHAR(2)     NOT NULL,
  is_default     BOOLEAN     NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL,
  CONSTRAINT ck_address_country_code CHECK (country_code ~ '^[A-Z]{2}$')
);

CREATE INDEX IF NOT EXISTS ix_address_user_id ON identity.address (user_id);
-- At most one default address per user.
CREATE UNIQUE INDEX IF NOT EXISTS ux_address_one_default_per_user
  ON identity.address (user_id) WHERE is_default;

-- One active token per user: an insert on create replaces the previous token.
CREATE TABLE IF NOT EXISTS identity.email_verification_token (
  id         UUID        PRIMARY KEY DEFAULT uuidv7(),
  user_id    UUID        NOT NULL REFERENCES identity."user" (id),
  -- SHA-256 of the raw token; the raw token is never stored.
  token_hash TEXT        NOT NULL,
  -- TTL 24 hours from creation.
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT ux_email_verification_token_user_id UNIQUE (user_id),
  CONSTRAINT ux_email_verification_token_hash UNIQUE (token_hash)
);

CREATE INDEX IF NOT EXISTS ix_email_verification_token_expires_at
  ON identity.email_verification_token (expires_at);

CREATE TABLE IF NOT EXISTS identity.password_reset_token (
  id         UUID        PRIMARY KEY DEFAULT uuidv7(),
  user_id    UUID        NOT NULL REFERENCES identity."user" (id),
  -- SHA-256 of the raw token.
  token_hash TEXT        NOT NULL,
  -- The portal that issued the token; no default. A token is valid only on that portal.
  portal     TEXT        NOT NULL,
  -- TTL 60 minutes from creation.
  expires_at TIMESTAMPTZ NOT NULL,
  -- Unused as built: a token is single-use because redeeming it deletes the row; a non-null value would still be rejected.
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT ux_password_reset_token_hash UNIQUE (token_hash)
);

CREATE INDEX IF NOT EXISTS ix_password_reset_token_user_id ON identity.password_reset_token (user_id);
CREATE INDEX IF NOT EXISTS ix_password_reset_token_expires_at ON identity.password_reset_token (expires_at);
