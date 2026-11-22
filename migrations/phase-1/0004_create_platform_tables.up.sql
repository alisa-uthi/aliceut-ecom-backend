-- platform.outbox_event and platform.processed_event (data-model-erd.md, schema platform).

-- All eleven columns an insert must name are NOT NULL; only id, publication_status and
-- attempt_count default, so an insert naming just a topic and a payload fails here, not at the relay.
CREATE TABLE IF NOT EXISTS platform.outbox_event (
  id                 UUID                              PRIMARY KEY DEFAULT uuidv7(),
  aggregate_type     TEXT                              NOT NULL,
  aggregate_id       UUID                              NOT NULL,
  topic              TEXT                              NOT NULL,
  key                TEXT                              NOT NULL,
  event_type         TEXT                              NOT NULL,
  event_version      INT                               NOT NULL,
  payload            JSONB                             NOT NULL,
  correlation_id     UUID                              NOT NULL,
  occurred_at        TIMESTAMPTZ                       NOT NULL,
  publication_status platform.outbox_publication_status NOT NULL DEFAULT 'PENDING',
  attempt_count      INT                               NOT NULL DEFAULT 0,
  published_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ                       NOT NULL,
  updated_at         TIMESTAMPTZ                       NOT NULL
);

-- Serves the relay poll (oldest PENDING first), the lag gauge and the pending count. Partial on
-- purpose: PUBLISHED rows are the bulk of the table and the relay never reads them.
CREATE INDEX IF NOT EXISTS ix_outbox_event_pending
  ON platform.outbox_event (created_at, id)
  WHERE publication_status = 'PENDING';

CREATE TABLE IF NOT EXISTS platform.processed_event (
  consumer_group TEXT        NOT NULL,
  event_id       UUID        NOT NULL,
  processed_at   TIMESTAMPTZ NOT NULL,
  outcome        TEXT        NOT NULL,
  PRIMARY KEY (consumer_group, event_id)
);

-- Serves the retention delete (ADR-0024); without it every cleanup batch scans the table.
CREATE INDEX IF NOT EXISTS ix_processed_event_processed_at
  ON platform.processed_event (processed_at);
