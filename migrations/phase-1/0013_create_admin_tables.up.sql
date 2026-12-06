-- admin.moderation_case and admin.keyword_blocklist (data-model-erd.md, schema admin).
-- source, status, decision, removal_category, match_type, enforcement and category are plain TEXT; their
-- allowed values are code constants (ADR-0035).
-- moderation_case.decided_by_user_id and keyword_blocklist.created_by are columns only: DB-12 adds the
-- references to identity.user. The reference to catalog.offer is inline, since that table exists.

CREATE TABLE IF NOT EXISTS admin.moderation_case (
  id                 UUID        PRIMARY KEY DEFAULT uuidv7(),
  offer_id           UUID        NOT NULL REFERENCES catalog.offer (id),
  -- Why the case was opened (what the moderation queue filters on); not the admin's removal judgement.
  source             TEXT        NOT NULL,
  -- Human-readable detail: matched terms, the offending category, or the admin's typed reason.
  reason             TEXT        NOT NULL,
  -- Machine-readable blocklist terms that triggered a KEYWORD_MATCH case; NULL for every other source.
  matched_terms      TEXT[],
  status             TEXT        NOT NULL,
  decision           TEXT,
  -- What the removing admin judged the listing to be; the category the seller is told (ET-09).
  removal_category   TEXT,
  decided_by_user_id UUID,
  created_at         TIMESTAMPTZ NOT NULL,
  decided_at         TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL,
  -- Present exactly when the decision is REMOVE. Written IS NOT DISTINCT FROM because a plain = against the
  -- NULL decision of an open case is NULL, which a CHECK accepts, and an undecided case could then carry one.
  CONSTRAINT ck_moderation_case_removal_category CHECK (
    (decision IS NOT DISTINCT FROM 'REMOVE') = (removal_category IS NOT NULL)
  )
);

-- The moderation queue: status filter, oldest first, keyset-paged on (created_at, id).
CREATE INDEX IF NOT EXISTS ix_moderation_case_queue ON admin.moderation_case (status, created_at, id);
-- The cases of one offer, and the keyword scan's check for terms already dismissed on it.
CREATE INDEX IF NOT EXISTS ix_moderation_case_offer_id ON admin.moderation_case (offer_id);
CREATE INDEX IF NOT EXISTS ix_moderation_case_source ON admin.moderation_case (source, status);

-- The listing-time keyword blocklist (FR-P-06c): admin-maintained, not hardcoded.
-- BIGSERIAL on purpose: admin configuration, not a domain aggregate, and the id never leaves the database (erd 1).
CREATE TABLE IF NOT EXISTS admin.keyword_blocklist (
  id          BIGSERIAL   PRIMARY KEY,
  term        TEXT        NOT NULL,
  -- How the scanner recognises the term. Independent of enforcement.
  match_type  TEXT        NOT NULL,
  -- What happens when it does: BLOCK refuses the submit, FLAG creates the listing and opens a case.
  -- Required with no default: the tier is the whole consequence of adding a term, so the admin chooses it.
  enforcement TEXT        NOT NULL,
  category    TEXT        NOT NULL,
  -- Terms are deactivated, never hard-deleted, so the audit trail behind a past flag stays readable.
  is_active   BOOLEAN     NOT NULL DEFAULT true,
  created_by  UUID        NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT ux_keyword_blocklist_term_match_type UNIQUE (term, match_type)
);

-- The listing-time guard loads the active terms into a cache; it never queries per save.
CREATE INDEX IF NOT EXISTS ix_keyword_blocklist_active ON admin.keyword_blocklist (id) WHERE is_active;
